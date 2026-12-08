/**
 * Hono application: REST + WebSocket + static UI.
 *
 * This is one adapter over the framework-agnostic core (`SessionStore`,
 * `SessionWatcher`, `openInFileManager`). A native t3code integration would
 * wrap the same core in its own Effect services instead of mounting this app.
 */

import { Hono, type Context } from "hono";
import { cors } from "hono/cors";
import { createBunWebSocket } from "hono/bun";
import type { ServerWebSocket } from "bun";
import { resolve } from "node:path";
import {
  CreateFeedback,
  CreateReply,
  CreateReviewer,
  CreateSession,
  OpenPathRequest,
  ReportRenderError,
  UpdateFeedback,
  UpdateReviewer,
  UpdateSession,
  formatFeedbackMarkdown,
  type LiveEvent,
  type Reviewer,
  type SessionSummary,
} from "@plan-presenter/protocol";
import { z } from "zod";
import { openInFileManager, OpenRefused } from "./open.ts";
import { FsSessionBackend } from "./fs-backend.ts";
import {
  Conflict,
  Forbidden,
  NotFound,
  SessionStore,
  publicReviewer,
  reviewerRef,
} from "./store.ts";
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
const FeedbackQuery = z.object({
  format: z.enum(["json", "md"]).optional(),
  pageId: z.string().optional(),
  status: z.string().optional(),
  kind: z.string().optional(),
  author: z.string().optional(),
  batch: z.coerce.number().int().optional(),
  since: z.coerce.number().int().optional(),
});
const PageBody = z.object({ source: z.string() });
const DeliveredBody = z.object({ through: z.number().int().nonnegative() });

export async function createHost(opts: HostOptions): Promise<Host> {
  const store = new SessionStore(new FsSessionBackend(opts.root));
  await store.init();

  const { upgradeWebSocket, websocket } = createBunWebSocket<ServerWebSocket>();
  // Keyed by the underlying socket: Hono gives every WebSocket event a fresh
  // WSContext wrapper, so the wrapper cannot identify the client again on close.
  const clients = new Map<unknown, { send: (data: string) => void }>();
  // Long-poll waiters (agent CLI `pp wait`) keyed by session id.
  const waiters = new Map<string, Set<(e: LiveEvent) => void>>();
  // Sessions whose last waiter left moments ago: `pp wait` re-polls every
  // 25 s, and the gap between two polls is not the agent going away.
  const lingering = new Map<string, ReturnType<typeof setTimeout>>();
  const waitGraceMs = opts.waitGraceMs ?? 5_000;

  const broadcast = (event: LiveEvent) => {
    const data = JSON.stringify(event);
    for (const [key, c] of clients) {
      try {
        c.send(data);
      } catch {
        clients.delete(key);
      }
    }
    const sid = "sessionId" in event ? event.sessionId : null;
    if (sid) for (const w of waiters.get(sid) ?? []) w(event);
    opts.onEvent?.(event);
  };

  /** Whether an agent is in `pp wait` on this session (see `waitGraceMs`). */
  const isAgentWaiting = (id: string) => (waiters.get(id)?.size ?? 0) > 0 || lingering.has(id);

  const addWaiter = (id: string, fn: (e: LiveEvent) => void) => {
    const was = isAgentWaiting(id);
    const t = lingering.get(id);
    if (t !== undefined) {
      clearTimeout(t);
      lingering.delete(id);
    }
    const set = waiters.get(id) ?? new Set();
    waiters.set(id, set);
    set.add(fn);
    if (!was) broadcast({ type: "agent.waiting", sessionId: id, waiting: true });
  };

  const removeWaiter = (id: string, fn: (e: LiveEvent) => void) => {
    const set = waiters.get(id);
    if (!set?.delete(fn) || set.size > 0) return;
    waiters.delete(id);
    lingering.set(
      id,
      setTimeout(() => {
        lingering.delete(id);
        if (!isAgentWaiting(id))
          broadcast({ type: "agent.waiting", sessionId: id, waiting: false });
      }, waitGraceMs),
    );
  };

  /** The store's summary plus live host state it cannot see. */
  const summary = async (id: string, viewer?: Reviewer): Promise<SessionSummary> => ({
    ...(await store.summary(id, viewer)),
    agentWaiting: isAgentWaiting(id),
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

  /** A token may only act on its own reviewer record; the owner path may act on any. */
  const ownReviewer = async (c: Context, id: string, rid: string) => {
    const me = await reviewerFor(c, id);
    if (me && me.id !== rid) throw new Forbidden("this review link belongs to another reviewer");
    return me;
  };

  app.onError((err, c) => {
    if (err instanceof NotFound) return c.json({ error: err.message }, 404);
    if (err instanceof Conflict) return c.json({ error: err.message }, 409);
    if (err instanceof Forbidden) return c.json({ error: err.message }, 403);
    if (err instanceof OpenRefused) return c.json({ error: err.message }, 403);
    if (err instanceof z.ZodError)
      return c.json({ error: "invalid request", issues: err.issues }, 400);
    if (err instanceof SyntaxError) return c.json({ error: `invalid JSON: ${err.message}` }, 400);
    console.error(err);
    return c.json({ error: err.message ?? "internal error" }, 500);
  });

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
      root: store.backend.root,
      pid: process.pid,
      execPath: process.execPath,
      startedAt,
      activity: {
        clients: clients.size,
        waiters: [...waiters.values()].reduce((n, set) => n + set.size, 0),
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

  app.get("/api/sessions/:id", async (c) => {
    const id = c.req.param("id");
    return c.json(await summary(id, await reviewerFor(c, id)));
  });

  /** "Mark as read": clear this viewer's "updated since you sent" highlights. */
  app.post("/api/sessions/:id/seen", async (c) => {
    const id = c.req.param("id");
    const me = await reviewerFor(c, id);
    await store.markSeen(id, me);
    return c.json(await summary(id, me));
  });

  app.patch("/api/sessions/:id", async (c) => {
    const id = c.req.param("id");
    const patch = UpdateSession.parse(await c.req.json());
    await store.updateSession(id, patch);
    broadcast({ type: "session.changed", sessionId: id });
    return c.json(await summary(id));
  });

  app.delete("/api/sessions/:id", async (c) => {
    const id = c.req.param("id");
    await store.deleteSession(id);
    broadcast({ type: "session.removed", sessionId: id });
    return c.json({ ok: true });
  });

  // ------------------------------------------------------------ reviewers
  // The agent's API for invites. Tokens are returned to the owner path only.
  app.get("/api/sessions/:id/reviewers", async (c) => {
    const id = c.req.param("id");
    const me = await reviewerFor(c, id);
    const list = await store.listReviewers(id);
    return c.json(me ? list.map(publicReviewer) : list);
  });

  app.post("/api/sessions/:id/reviewers", async (c) => {
    const id = c.req.param("id");
    const raw = await c.req.text();
    const body = CreateReviewer.parse(raw.trim() ? JSON.parse(raw) : {});
    const r = await store.createReviewer(id, body);
    broadcast({ type: "session.changed", sessionId: id });
    return c.json(r, 201);
  });

  /** The record behind the token on this request (what the UI shows as "Reviewing as"). */
  app.get("/api/sessions/:id/reviewers/me", async (c) => {
    const id = c.req.param("id");
    const me = await reviewerFor(c, id);
    if (!me) throw new NotFound("no review token on this request");
    await store.markReviewerSeen(id, me.id);
    return c.json(publicReviewer(me));
  });

  app.patch("/api/sessions/:id/reviewers/:rid", async (c) => {
    const id = c.req.param("id");
    const rid = c.req.param("rid");
    const me = await ownReviewer(c, id, rid);
    const r = await store.updateReviewer(id, rid, UpdateReviewer.parse(await c.req.json()));
    broadcast({ type: "session.changed", sessionId: id });
    // The name is copied onto their items, so viewers refresh feedback too.
    broadcast({ type: "feedback.changed", sessionId: id, feedbackId: "*" });
    return c.json(me ? publicReviewer(r) : r);
  });

  /** Reviewer says they are done; wakes `pp wait` even with nothing to send. */
  app.post("/api/sessions/:id/reviewers/:rid/submit", async (c) => {
    const id = c.req.param("id");
    const rid = c.req.param("rid");
    const me = await ownReviewer(c, id, rid);
    const r = await store.submitReview(id, rid);
    // Done reviewing means they have read what is there.
    await store.markSeen(id, r);
    broadcast({ type: "reviewer.submitted", sessionId: id, reviewer: reviewerRef(r) });
    broadcast({ type: "session.changed", sessionId: id });
    return c.json(me ? publicReviewer(r) : r);
  });

  // ---------------------------------------------------------------- pages
  app.get("/api/sessions/:id/pages", async (c) => {
    const id = c.req.param("id");
    const ids = await store.listPageIds(id);
    return c.json(await Promise.all(ids.map((p) => store.getPage(id, p))));
  });

  app.get("/api/sessions/:id/pages/:pageId", async (c) =>
    c.json(await store.getPage(c.req.param("id"), c.req.param("pageId"))),
  );

  app.get("/api/sessions/:id/pages/:pageId/source", async (c) =>
    c.text(await store.readPageSource(c.req.param("id"), c.req.param("pageId"))),
  );

  app.put("/api/sessions/:id/pages/:pageId", async (c) => {
    const id = c.req.param("id");
    const pageId = c.req.param("pageId");
    const { source } = PageBody.parse(await c.req.json());
    await store.writePage(id, pageId, source);
    broadcast({ type: "page.changed", sessionId: id, pageId });
    await store.resolveRenderErrors(id, pageId);
    return c.json(await store.getPage(id, pageId));
  });

  app.delete("/api/sessions/:id/pages/:pageId", async (c) => {
    const id = c.req.param("id");
    const pageId = c.req.param("pageId");
    await store.deletePage(id, pageId);
    broadcast({ type: "page.removed", sessionId: id, pageId });
    return c.json({ ok: true });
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

  // ------------------------------------------------------------- feedback
  app.get("/api/sessions/:id/feedback", async (c) => {
    const id = c.req.param("id");
    const q = FeedbackQuery.parse(c.req.query());
    const items = await store.listFeedback(id, q);
    if (q.format === "md") {
      const s = await store.summary(id);
      return c.text(formatFeedbackMarkdown(s, items, { sessionDir: s.dir }));
    }
    return c.json(items);
  });

  app.post("/api/sessions/:id/feedback", async (c) => {
    const id = c.req.param("id");
    const body = CreateFeedback.parse(await c.req.json());
    const item = await store.createFeedback(id, body, await reviewerFor(c, id));
    broadcast({ type: "feedback.changed", sessionId: id, feedbackId: item.id });
    return c.json(item, 201);
  });

  app.patch("/api/sessions/:id/feedback/:fid", async (c) => {
    const id = c.req.param("id");
    const fid = c.req.param("fid");
    const patch = UpdateFeedback.parse(await c.req.json());
    const item = await store.updateFeedback(id, fid, patch, await reviewerFor(c, id));
    broadcast({ type: "feedback.changed", sessionId: id, feedbackId: fid });
    return c.json(item);
  });

  app.delete("/api/sessions/:id/feedback/:fid", async (c) => {
    const id = c.req.param("id");
    const fid = c.req.param("fid");
    await store.deleteFeedback(id, fid, await reviewerFor(c, id));
    broadcast({ type: "feedback.changed", sessionId: id, feedbackId: fid });
    return c.json({ ok: true });
  });

  app.post("/api/sessions/:id/feedback/:fid/replies", async (c) => {
    const id = c.req.param("id");
    const fid = c.req.param("fid");
    const { author, body } = CreateReply.parse(await c.req.json());
    const item = await store.addReply(id, fid, author, body, await reviewerFor(c, id));
    broadcast({ type: "feedback.changed", sessionId: id, feedbackId: fid });
    return c.json(item);
  });

  /** Viewer-side render failure (mermaid, chart, asset, runtime, component). */
  app.post("/api/sessions/:id/errors", async (c) => {
    const id = c.req.param("id");
    const body = ReportRenderError.parse(await c.req.json());
    const r = await store.reportRenderError(id, body);
    return c.json(r, r.created ? 201 : 200);
  });

  /** Human pressed "Send to agent". A reviewer's token sends only their items. */
  app.post("/api/sessions/:id/send", async (c) => {
    const id = c.req.param("id");
    const me = await reviewerFor(c, id);
    const result = await store.sendBatch(id, me);
    broadcast({
      type: "feedback.batch",
      sessionId: id,
      batch: result.batch,
      ...(me && { reviewer: reviewerRef(me) }),
    });
    broadcast({ type: "session.changed", sessionId: id });
    return c.json(result);
  });

  /**
   * Long-poll for the agent CLI: resolves when a feedback batch is sent, a
   * render error appears, a reviewer marks themselves done (or any feedback
   * changes if `any=1`), or after `timeout` ms with `{timedOut}`.
   *
   * Level-triggered for batches: one sent while no agent was waiting (the
   * agent died, timed out, or had not started) is returned at once with
   * `pending: true`, oldest first. The agent advances the cursor with
   * POST …/delivered once it has the batch, so a crash in between replays it.
   */
  app.get("/api/sessions/:id/wait", async (c) => {
    const id = c.req.param("id");
    await store.readManifest(id);
    const any = c.req.query("any") === "1";
    const timeout = Math.min(Number(c.req.query("timeout") ?? 25_000), 120_000);
    const missed = await store.nextUndeliveredBatch(id);
    if (missed) {
      const event: LiveEvent = {
        type: "feedback.batch",
        sessionId: id,
        batch: missed.batch,
        ...(missed.reviewer && { reviewer: missed.reviewer }),
      };
      return c.json({ timedOut: false, pending: true, event });
    }
    // No await between the check above and subscribing below: a batch sent
    // from here on reaches the waiter as a live event, one sent before it was
    // in the file.
    const signal = c.req.raw.signal;
    const event = await new Promise<LiveEvent | null>((resolvePromise) => {
      const finish = (e: LiveEvent | null) => {
        clearTimeout(timer);
        signal.removeEventListener("abort", onAbort);
        removeWaiter(id, fn);
        resolvePromise(e);
      };
      const timer = setTimeout(() => finish(null), timeout);
      // The agent was killed mid-poll: stop counting it as waiting now rather
      // than at the timeout.
      const onAbort = () => finish(null);
      const fn = (e: LiveEvent) => {
        if (
          e.type === "feedback.batch" ||
          e.type === "render.error" ||
          e.type === "reviewer.submitted" ||
          (any && e.type === "feedback.changed")
        )
          finish(e);
      };
      if (signal.aborted) {
        finish(null);
        return;
      }
      signal.addEventListener("abort", onAbort);
      addWaiter(id, fn);
    });
    return c.json({ timedOut: event === null, pending: false, event });
  });

  /** The agent has the batches up to `through`; later waits will not replay them. */
  app.post("/api/sessions/:id/delivered", async (c) => {
    const id = c.req.param("id");
    const { through } = DeliveredBody.parse(await c.req.json());
    const r = await store.markDelivered(id, through);
    broadcast({ type: "session.changed", sessionId: id });
    return c.json(r);
  });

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
      for (const t of lingering.values()) clearTimeout(t);
      lingering.clear();
    },
  };
}
