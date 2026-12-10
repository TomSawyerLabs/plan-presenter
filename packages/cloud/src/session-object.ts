/**
 * One plan-presenter session: its pages, feedback, baselines, live sockets
 * and agent long-polls, in a SQLite-backed Durable Object.
 *
 * It mounts the same `sessionRoutes` as the local host. The Worker has
 * already checked the caller belongs to the session's group and forwards
 * their role; `authorize` maps that role onto read / review / author.
 *
 * Whenever the session's summary changes, an alarm writes it to the D1
 * `sessions` row, so listing sessions never has to wake every object.
 */

import { DurableObject } from "cloudflare:workers";
import { Hono, type Context } from "hono";
import {
  Forbidden,
  LiveHub,
  SessionStore,
  errorHandler,
  sessionRoutes,
} from "@plan-presenter/host/core";
import type { CreateSession, LiveEvent, SessionSummary } from "@plan-presenter/protocol";
import { Db } from "./db.ts";
import { DoSessionBackend } from "./do-backend.ts";
import { ForwardedIdentity, IDENTITY_HEADER, allows, viewerOf } from "./identity.ts";
import { VERSION } from "./version.ts";

/** Debounce for writing the summary to D1 after a change. */
const SYNC_DELAY_MS = 500;

export class SessionObject extends DurableObject<Env> {
  private backend: DoSessionBackend;
  private store: SessionStore<DoSessionBackend>;
  private live: LiveHub;
  private app: Hono;

  constructor(ctx: DurableObjectState, env: Env) {
    super(ctx, env);
    this.backend = new DoSessionBackend(ctx.storage);
    this.store = new SessionStore(this.backend);
    this.live = new LiveHub((event) => {
      const data = JSON.stringify(event);
      for (const ws of this.ctx.getWebSockets()) {
        try {
          ws.send(data);
        } catch {
          /* closing; the runtime drops it */
        }
      }
      if (event.type === "agent.waiting") this.scheduleSync();
    });
    this.store.onRenderError = (item) => {
      this.live.broadcast({
        type: "render.error",
        sessionId: item.sessionId,
        pageId: item.anchor.pageId,
        feedbackId: item.id,
      });
      this.live.broadcast({
        type: "feedback.changed",
        sessionId: item.sessionId,
        feedbackId: item.id,
      });
      this.scheduleSync();
    };

    const identity = (c: Context): ForwardedIdentity => {
      const raw = c.req.header(IDENTITY_HEADER);
      if (!raw) throw new Forbidden("no identity forwarded");
      return ForwardedIdentity.parse(JSON.parse(raw));
    };

    this.app = new Hono();
    this.app.onError(errorHandler);
    this.app.route(
      "/api/sessions",
      sessionRoutes({
        store: this.store,
        live: this.live,
        viewerFor: async (c) => viewerOf(identity(c)),
        authorize: async (c, id, action) => {
          if (this.backend.sessionId() !== id) throw new Forbidden(`not session ${id}`);
          if (!allows(identity(c).role, action))
            throw new Forbidden(`a ${identity(c).role} may not ${action} this session`);
        },
        me: async (c, id) => {
          const viewer = viewerOf(identity(c));
          return viewer ? this.store.ensureReviewer(id, viewer) : null;
        },
        onSessionChanged: () => this.scheduleSync(),
        deliverEachComment: true,
      }),
    );
  }

  override async fetch(req: Request): Promise<Response> {
    if (new URL(req.url).pathname === "/ws") return this.acceptSocket(req);
    return this.app.fetch(req);
  }

  // ------------------------------------------------------------------ RPC

  /** Called by the Worker once the D1 row exists. */
  async create(input: CreateSession & { id: string }, origin: string): Promise<void> {
    this.backend.setOrigin(origin);
    await this.store.createSession(input);
    await this.syncNow();
  }

  /** Remove everything this object holds and drop its sockets. */
  async destroy(): Promise<void> {
    const id = this.backend.sessionId();
    if (!id) return;
    this.live.broadcast({ type: "session.removed", sessionId: id });
    for (const ws of this.ctx.getWebSockets()) ws.close(1000, "session deleted");
    this.live.stop();
    await this.ctx.storage.deleteAlarm();
    await this.store.deleteSession(id);
  }

  /** An event the Worker caused (an asset upload) that viewers should hear about. */
  async notify(event: LiveEvent): Promise<void> {
    this.live.broadcast(event);
  }

  // ------------------------------------------------------- summary -> D1

  private scheduleSync(): void {
    void (async () => {
      if ((await this.ctx.storage.getAlarm()) === null)
        await this.ctx.storage.setAlarm(Date.now() + SYNC_DELAY_MS);
    })();
  }

  private async syncNow(): Promise<SessionSummary> {
    const id = this.backend.sessionId();
    if (!id) throw new Error("sync of a session object that holds no session");
    const summary: SessionSummary = {
      ...(await this.store.summary(id)),
      agentWaiting: this.live.isAgentWaiting(id),
    };
    await new Db(this.env.DB).saveSummary(summary);
    return summary;
  }

  override async alarm(): Promise<void> {
    if (this.backend.sessionId()) await this.syncNow();
  }

  // ------------------------------------------------------------ sockets

  private acceptSocket(req: Request): Response {
    if (req.headers.get("upgrade") !== "websocket")
      return new Response("expected a WebSocket upgrade", { status: 426 });
    const pair = new WebSocketPair();
    const [client, server] = [pair[0], pair[1]];
    this.ctx.acceptWebSocket(server);
    server.send(JSON.stringify({ type: "hello", hostVersion: VERSION } satisfies LiveEvent));
    return new Response(null, { status: 101, webSocket: client });
  }

  /** Viewers only listen; anything they send is ignored. */
  override async webSocketMessage(): Promise<void> {}

  override async webSocketClose(ws: WebSocket, code: number): Promise<void> {
    try {
      ws.close(code === 1005 ? 1000 : code, "closed");
    } catch {
      /* already closed */
    }
  }
}
