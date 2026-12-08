/**
 * Hono application: REST + WebSocket + static UI.
 *
 * This is one adapter over the framework-agnostic core (`SessionStore`,
 * `sessionRoutes`, `LiveHub`) plus the local-only pieces (`FsSessionBackend`,
 * `SessionWatcher`, `openInFileManager`). A native t3code integration would
 * wrap the same core in its own Effect services instead of mounting this app.
 */

import { Hono, type Context } from "hono";
import { cors } from "hono/cors";
import { createBunWebSocket } from "hono/bun";
import type { ServerWebSocket } from "bun";
import { resolve } from "node:path";
import {
  CreateSession,
  OpenPathRequest,
  type LiveEvent,
  type Reviewer,
  type SessionSummary,
} from "@plan-presenter/protocol";
import { z } from "zod";
import { openInFileManager, OpenRefused } from "./open.ts";
import { FsSessionBackend } from "./fs-backend.ts";
import { LiveHub } from "./live.ts";
import { errorHandler, sessionRoutes } from "./routes.ts";
import { Forbidden, SessionStore } from "./store.ts";
import { SessionWatcher } from "./watcher.ts";
import { uiFilesFromDir, type UiFiles } from "./ui-files.ts";
import pkg from "../package.json" with { type: "json" };

export const HOST_VERSION: string = pkg.version;

export interface HostOptions {
  /** Directory holding session folders + registry. */
  root: string;
  /** Built UI files (embedded or on disk). Takes precedence over `uiDir`. */
  ui?: UiFiles | null;
  /** Built UI directory (contains index.html). Optional in dev (Vite serves it). */
  uiDir?: string;
  /** Called for every live event; used by embedders that want their own transport. */
  onEvent?: (event: LiveEvent) => void;
  /**
   * How long a session still counts as having an agent waiting after its
   * last `pp wait` long-poll ends. Covers the moment between one poll and the
   * next, so the UI does not flicker. Default 5000 ms.
   */
  waitGraceMs?: number;
}

export interface Host {
  app: Hono;
  store: SessionStore<FsSessionBackend>;
  watcher: SessionWatcher;
  websocket: ReturnType<typeof createBunWebSocket<ServerWebSocket>>["websocket"];
  broadcast: (event: LiveEvent) => void;
  stop: () => Promise<void>;
}

const RegisterSession = z.object({ dir: z.string().min(1) });

export async function createHost(opts: HostOptions): Promise<Host> {
  const store = new SessionStore(new FsSessionBackend(opts.root));
  await store.init();

  const { upgradeWebSocket, websocket } = createBunWebSocket<ServerWebSocket>();
  // Keyed by the underlying socket: Hono gives every WebSocket event a fresh
  // WSContext wrapper, so the wrapper cannot identify the client again on close.
  const clients = new Map<unknown, { send: (data: string) => void }>();

  const live = new LiveHub((event) => {
    const data = JSON.stringify(event);
    for (const [key, c] of clients) {
      try {
        c.send(data);
      } catch {
        clients.delete(key);
      }
    }
    opts.onEvent?.(event);
  }, opts.waitGraceMs ?? 5_000);
  const broadcast = (event: LiveEvent) => live.broadcast(event);

  /** The store's summary plus live host state it cannot see. */
  const summary = async (id: string): Promise<SessionSummary> => ({
    ...(await store.summary(id)),
    agentWaiting: live.isAgentWaiting(id),
  });

  // Render errors created/reopened by the store (compile errors, viewer
  // reports) wake `pp wait` and refresh the UI.
  store.onRenderError = (item, _created) => {
    broadcast({
      type: "render.error",
      sessionId: item.sessionId,
      pageId: item.anchor.pageId,
      feedbackId: item.id,
    });
    broadcast({ type: "feedback.changed", sessionId: item.sessionId, feedbackId: item.id });
  };

  /**
   * A page was written (agent edit): clear its render errors, then compile it
   * right away so compile errors reach the agent without waiting for a viewer.
   */
  const onPageChanged = async (sessionId: string, pageId: string) => {
    try {
      const n = await store.resolveRenderErrors(sessionId, pageId);
      if (n > 0) broadcast({ type: "feedback.changed", sessionId, feedbackId: "*" });
      await store.getPage(sessionId, pageId);
    } catch (err) {
      console.warn(`recompile of ${sessionId}/${pageId} failed:`, (err as Error).message);
    }
  };

  const watcher = new SessionWatcher(store, (event) => {
    broadcast(event);
    if (event.type === "page.changed") void onPageChanged(event.sessionId, event.pageId);
  });
  watcher.start();

  const app = new Hono();
  app.use("/api/*", cors());

  /**
   * Invite-token resolution. `X-PP-Reviewer: <token>` (or `?reviewer=<token>`)
   * names the reviewer making the request; the token must belong to this
   * session. No token is the owner path, which behaves as it always has: this
   * is attribution, not authentication (the host has none; see README).
   */
  const reviewerFor = async (c: Context, id: string): Promise<Reviewer | undefined> => {
    const token = c.req.header("x-pp-reviewer") ?? c.req.query("reviewer");
    if (!token) return undefined;
    const r = await store.findReviewerByToken(id, token);
    if (!r) throw new Forbidden("this review link is not valid for this session");
    return r;
  };

  app.onError((err, c) =>
    err instanceof OpenRefused ? c.json({ error: err.message }, 403) : errorHandler(err, c),
  );

  // ----------------------------------------------------------------- meta
  // Activity is what the auto-updater uses to decide the host is idle and can
  // be restarted into a new version without disturbing anyone.
  const startedAt = new Date().toISOString();
  let lastRequestAt: number | null = null;
  app.use("/api/*", async (c, next) => {
    if (c.req.path !== "/api/health") lastRequestAt = Date.now();
    await next();
  });
  app.get("/api/health", (c) =>
    c.json({
      ok: true,
      version: HOST_VERSION,
      mode: "local",
      root: store.backend.root,
      pid: process.pid,
      execPath: process.execPath,
      startedAt,
      activity: {
        clients: clients.size,
        waiters: live.waiterCount(),
        lastRequestAt: lastRequestAt === null ? null : new Date(lastRequestAt).toISOString(),
      },
    }),
  );

  // ------------------------------------------------------------- sessions
  app.get("/api/sessions", async (c) => {
    const ids = await store.listSessionIds();
    const summaries = await Promise.all(
      ids.map(async (id) => {
        try {
          return await summary(id);
        } catch (err) {
          console.warn(`skipping session ${id}:`, (err as Error).message);
          return null;
        }
      }),
    );
    return c.json(
      summaries.filter((s) => s !== null).sort((a, b) => b.updatedAt.localeCompare(a.updatedAt)),
    );
  });

  app.post("/api/sessions", async (c) => {
    const body = CreateSession.parse(await c.req.json());
    const m = await store.createSession(body);
    broadcast({ type: "session.changed", sessionId: m.id });
    return c.json(await summary(m.id), 201);
  });

  app.post("/api/sessions/register", async (c) => {
    const { dir } = RegisterSession.parse(await c.req.json());
    const m = await store.backend.registerExternal(dir);
    watcher.add(resolve(dir));
    broadcast({ type: "session.changed", sessionId: m.id });
    return c.json(await summary(m.id), 201);
  });

  // Assets: anything inside the session dir, read-only, no traversal.
  app.get("/api/sessions/:id/files/*", async (c) => {
    const id = c.req.param("id");
    const rel = decodeURIComponent(c.req.path.split(`/files/`).slice(1).join("/files/"));
    const abs = await store.backend.assetPath(id, rel);
    const file = Bun.file(abs);
    return new Response(file, {
      headers: {
        "content-type": file.type || "application/octet-stream",
        "cache-control": "no-cache",
      },
    });
  });

  // Everything else about one session: shared with the cloud session DO.
  app.route(
    "/api/sessions",
    sessionRoutes({
      store,
      live,
      viewerFor: reviewerFor,
      // No authentication on the local host (see README): every request may
      // do everything; an invite token only limits feedback to its own items.
      authorize: async () => {},
      me: async (c, id) => {
        const me = await reviewerFor(c, id);
        if (!me) return null;
        await store.markReviewerSeen(id, me.id);
        return me;
      },
    }),
  );

  // ----------------------------------------------------------------- open
  app.post("/api/open", async (c) => {
    const { sessionId, path } = OpenPathRequest.parse(await c.req.json());
    const m = await store.readManifest(sessionId);
    const roots = [...m.allowedRoots, store.backend.sessionDir(sessionId)];
    return c.json(await openInFileManager(path, roots));
  });

  // ------------------------------------------------------------ websocket
  app.get(
    "/ws",
    upgradeWebSocket(() => ({
      onOpen(_evt, ws) {
        clients.set(ws.raw ?? ws, { send: (d: string) => ws.send(d) });
        ws.send(JSON.stringify({ type: "hello", hostVersion: HOST_VERSION } satisfies LiveEvent));
      },
      onClose(_evt, ws) {
        clients.delete(ws.raw ?? ws);
      },
      onError(_evt, ws) {
        clients.delete(ws.raw ?? ws);
      },
    })),
  );

  // -------------------------------------------------------------- static UI
  const ui = opts.ui ?? (opts.uiDir ? uiFilesFromDir(opts.uiDir) : null);
  if (ui) {
    app.get("/*", (c) => {
      const url = new URL(c.req.url);
      const rel = decodeURIComponent(url.pathname).replace(/^\/+/, "");
      const f = rel ? ui.get(rel) : null;
      if (f) {
        // Vite fingerprints everything under assets/; index.html must stay fresh.
        const immutable = rel.startsWith("assets/");
        return new Response(f, {
          headers: {
            "content-type": f.type || "application/octet-stream",
            "cache-control": immutable ? "public, max-age=31536000, immutable" : "no-cache",
          },
        });
      }
      // SPA fallback (hash routing, so any path serves the shell).
      return new Response(ui.get("index.html"), {
        headers: { "content-type": "text/html; charset=utf-8", "cache-control": "no-cache" },
      });
    });
  } else {
    app.get("/", (c) =>
      c.text(
        "plan-presenter host is running, but no built UI was found.\n" +
          "Run `bun run build` in the repo, or `bun run dev:ui` for the Vite dev server.\n",
      ),
    );
  }

  return {
    app,
    store,
    watcher,
    websocket,
    broadcast,
    stop: async () => {
      await watcher.stop();
      clients.clear();
      live.stop();
    },
  };
}
