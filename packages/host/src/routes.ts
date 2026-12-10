/**
 * The per-session REST API (`/api/sessions/:id/...`), shared by the local Bun
 * host and the cloud session Durable Object. Portable: Hono and the core only.
 *
 * Each adapter supplies identity and permission rules:
 *  - local host: an invite token names a reviewer, nothing else is checked
 *    (attribution, not authentication; see README);
 *  - cloud: the Worker has already verified the sign-in, and the DO maps the
 *    user's group role onto `authorize`.
 *
 * Not here, because they differ per adapter: listing and creating sessions,
 * session assets, "open folder", and the WebSocket.
 */

import { Hono, type Context, type ErrorHandler } from "hono";
import {
  CreateFeedback,
  CreateReply,
  CreateReviewer,
  ReportRenderError,
  UpdateFeedback,
  UpdateReviewer,
  UpdateSession,
  formatFeedbackMarkdown,
  type LiveEvent,
  type Reviewer,
  type ReviewerMe,
  type SessionSummary,
} from "@plan-presenter/protocol";
import { z } from "zod";
import { Conflict, Forbidden, NotFound } from "./backend.ts";
import type { LiveHub } from "./live.ts";
import { publicReviewer, reviewerRef, type SessionStore, type Viewer } from "./store.ts";

/**
 * What a request may do:
 *  - `read`: see the session, its pages and feedback;
 *  - `review`: leave, edit, and send feedback (own items unless moderator);
 *  - `author`: what agents and contributors do: change the session and its
 *    pages, wait for and acknowledge feedback, write as the agent.
 */
export type Action = "read" | "review" | "author";

export interface SessionRoutesOptions {
  store: SessionStore;
  live: LiveHub;
  /** Who is asking; undefined is the owner/agent path (full rights, nothing stamped). */
  viewerFor(c: Context, id: string): Promise<Viewer | undefined>;
  /** Throw `Forbidden` when the request may not do `action` on session `id`. */
  authorize(c: Context, id: string, action: Action): Promise<void>;
  /**
   * The reviewer record behind this request (the UI's "Reviewing as"), marked
   * as seen; null when the request carries no reviewer identity.
   */
  me(c: Context, id: string): Promise<Reviewer | null>;
  /** Called after any change that alters the session's summary (cloud: sync the index). */
  onSessionChanged?(id: string): void;
  /**
   * Hand every human comment, edit, and reply to the agent as it happens
   * instead of waiting for "Send to agent" (cloud: comments are already
   * shared with everyone the moment they are saved, so there is no outbox).
   */
  deliverEachComment?: boolean;
}

const FeedbackQuery = z.object({
  format: z.enum(["json", "md"]).optional(),
  pageId: z.string().optional(),
  status: z.string().optional(),
  kind: z.string().optional(),
  author: z.string().optional(),
  batch: z.coerce.number().int().optional(),
  since: z.coerce.number().int().optional(),
  /**
   * Directory to show page paths under (md format). A cloud agent passes its
   * local mirror, since the instance cannot know where the agent's files are.
   */
  dir: z.string().optional(),
});
const PageBody = z.object({ source: z.string() });
const DeliveredBody = z.object({ through: z.number().int().nonnegative() });

/** Error mapping shared by every adapter's app. */
export const errorHandler: ErrorHandler = (err, c) => {
  if (err instanceof NotFound) return c.json({ error: err.message }, 404);
  if (err instanceof Conflict) return c.json({ error: err.message }, 409);
  if (err instanceof Forbidden) return c.json({ error: err.message }, 403);
  if (err instanceof z.ZodError)
    return c.json({ error: "invalid request", issues: err.issues }, 400);
  if (err instanceof SyntaxError) return c.json({ error: `invalid JSON: ${err.message}` }, 400);
  console.error(err);
  return c.json({ error: err.message ?? "internal error" }, 500);
};

/** Routes relative to the mount point `/api/sessions`. */
export function sessionRoutes(opts: SessionRoutesOptions): Hono {
  const { store, live, viewerFor, authorize } = opts;
  const app = new Hono();
  app.onError(errorHandler);

  const broadcast = (event: LiveEvent) => {
    live.broadcast(event);
    if (event.type === "session.changed") opts.onSessionChanged?.(event.sessionId);
  };

  /** The store's summary plus live state it cannot see. */
  const summary = async (id: string, viewer?: Viewer): Promise<SessionSummary> => ({
    ...(await store.summary(id, viewer)),
    agentWaiting: live.isAgentWaiting(id),
  });

  /** Check `action`, then resolve the viewer. */
  const as = async (c: Context, action: Action): Promise<[string, Viewer | undefined]> => {
    const id = c.req.param("id")!;
    await authorize(c, id, action);
    return [id, await viewerFor(c, id)];
  };

  /** With `deliverEachComment`, wake `pp wait` with this human change now. */
  const deliverNow = async (id: string, feedbackId: string, me: Viewer | undefined) => {
    if (!opts.deliverEachComment) return;
    const batch = await store.deliver(id, feedbackId);
    broadcast({
      type: "feedback.batch",
      sessionId: id,
      batch,
      ...(me && { reviewer: reviewerRef(me) }),
    });
  };

  /** A viewer may only act on their own reviewer record unless they moderate. */
  const assertSelf = (me: Viewer | undefined, rid: string) => {
    if (me && !me.moderator && me.id !== rid)
      throw new Forbidden("this review link belongs to another reviewer");
  };

  // ------------------------------------------------------------- sessions
  app.get("/:id", async (c) => {
    const [id, me] = await as(c, "read");
    return c.json(await summary(id, me));
  });

  /** "Mark as read": clear this viewer's "updated since you sent" highlights. */
  app.post("/:id/seen", async (c) => {
    const [id, me] = await as(c, "review");
    await store.markSeen(id, me);
    return c.json(await summary(id, me));
  });

  app.patch("/:id", async (c) => {
    const [id] = await as(c, "author");
    const patch = UpdateSession.parse(await c.req.json());
    await store.updateSession(id, patch);
    broadcast({ type: "session.changed", sessionId: id });
    return c.json(await summary(id));
  });

  app.delete("/:id", async (c) => {
    const [id] = await as(c, "author");
    await store.deleteSession(id);
    broadcast({ type: "session.removed", sessionId: id });
    return c.json({ ok: true });
  });

  // ------------------------------------------------------------ reviewers
  // Tokens are returned to the owner path only.
  app.get("/:id/reviewers", async (c) => {
    const [id, me] = await as(c, "read");
    const list = await store.listReviewers(id);
    return c.json(me ? list.map(publicReviewer) : list);
  });

  /** A local invite link (`pp invite`). */
  app.post("/:id/reviewers", async (c) => {
    const [id] = await as(c, "author");
    const raw = await c.req.text();
    const body = CreateReviewer.parse(raw.trim() ? JSON.parse(raw) : {});
    const r = await store.createReviewer(id, body);
    broadcast({ type: "session.changed", sessionId: id });
    return c.json(r, 201);
  });

  /** The reviewer behind this request (what the UI shows as "Reviewing as"). */
  app.get("/:id/reviewers/me", async (c) => {
    const [id, viewer] = await as(c, "read");
    const r = await opts.me(c, id);
    if (!r) throw new NotFound("no reviewer identity on this request");
    return c.json({
      ...publicReviewer(r),
      moderator: viewer?.moderator === true,
    } satisfies ReviewerMe);
  });

  app.patch("/:id/reviewers/:rid", async (c) => {
    const [id, me] = await as(c, "review");
    const rid = c.req.param("rid");
    assertSelf(me, rid);
    const r = await store.updateReviewer(id, rid, UpdateReviewer.parse(await c.req.json()));
    broadcast({ type: "session.changed", sessionId: id });
    // The name is copied onto their items, so viewers refresh feedback too.
    broadcast({ type: "feedback.changed", sessionId: id, feedbackId: "*" });
    return c.json(me ? publicReviewer(r) : r);
  });

  // ---------------------------------------------------------------- pages
  app.get("/:id/pages", async (c) => {
    const [id] = await as(c, "read");
    const ids = await store.listPageIds(id);
    return c.json(await Promise.all(ids.map((p) => store.getPage(id, p))));
  });

  app.get("/:id/pages/:pageId", async (c) => {
    const [id] = await as(c, "read");
    return c.json(await store.getPage(id, c.req.param("pageId")));
  });

  app.get("/:id/pages/:pageId/source", async (c) => {
    const [id] = await as(c, "read");
    return c.text(await store.readPageSource(id, c.req.param("pageId")));
  });

  app.put("/:id/pages/:pageId", async (c) => {
    const [id] = await as(c, "author");
    const pageId = c.req.param("pageId");
    const { source } = PageBody.parse(await c.req.json());
    await store.writePage(id, pageId, source);
    broadcast({ type: "page.changed", sessionId: id, pageId });
    await store.resolveRenderErrors(id, pageId);
    const page = await store.getPage(id, pageId);
    opts.onSessionChanged?.(id);
    return c.json(page);
  });

  app.delete("/:id/pages/:pageId", async (c) => {
    const [id] = await as(c, "author");
    const pageId = c.req.param("pageId");
    await store.deletePage(id, pageId);
    broadcast({ type: "page.removed", sessionId: id, pageId });
    opts.onSessionChanged?.(id);
    return c.json({ ok: true });
  });

  // ------------------------------------------------------------- feedback
  app.get("/:id/feedback", async (c) => {
    const [id] = await as(c, "read");
    const q = FeedbackQuery.parse(c.req.query());
    const items = await store.listFeedback(id, q);
    if (q.format === "md") {
      const s = await store.summary(id);
      return c.text(formatFeedbackMarkdown(s, items, { sessionDir: q.dir ?? s.dir }));
    }
    return c.json(items);
  });

  app.post("/:id/feedback", async (c) => {
    const body = CreateFeedback.parse(await c.req.json());
    // Only agents (and the local owner path) write as the agent or the system.
    const [id, me] = await as(c, body.author === "human" ? "review" : "author");
    const item = await store.createFeedback(id, body, me);
    broadcast({ type: "feedback.changed", sessionId: id, feedbackId: item.id });
    if (body.author === "human") await deliverNow(id, item.id, me);
    opts.onSessionChanged?.(id);
    return c.json(item, 201);
  });

  app.patch("/:id/feedback/:fid", async (c) => {
    const [id, me] = await as(c, "review");
    const fid = c.req.param("fid");
    const patch = UpdateFeedback.parse(await c.req.json());
    const item = await store.updateFeedback(id, fid, patch, me);
    broadcast({ type: "feedback.changed", sessionId: id, feedbackId: fid });
    // A person rewording a comment or changing an answer; not a status change
    // (resolving), and not the agent's own edits.
    if (me && item.author === "human" && (patch.body !== undefined || patch.data !== undefined))
      await deliverNow(id, fid, me);
    opts.onSessionChanged?.(id);
    return c.json(item);
  });

  app.delete("/:id/feedback/:fid", async (c) => {
    const [id, me] = await as(c, "review");
    const fid = c.req.param("fid");
    await store.deleteFeedback(id, fid, me);
    broadcast({ type: "feedback.changed", sessionId: id, feedbackId: fid });
    opts.onSessionChanged?.(id);
    return c.json({ ok: true });
  });

  app.post("/:id/feedback/:fid/replies", async (c) => {
    const { author, body } = CreateReply.parse(await c.req.json());
    const [id, me] = await as(c, author === "human" ? "review" : "author");
    const fid = c.req.param("fid");
    const item = await store.addReply(id, fid, author, body, me);
    broadcast({ type: "feedback.changed", sessionId: id, feedbackId: fid });
    // The whole thread goes again, so the agent reads the reply in context.
    if (author === "human") await deliverNow(id, fid, me);
    return c.json(item);
  });

  /** Viewer-side render failure (mermaid, chart, asset, runtime, component). */
  app.post("/:id/errors", async (c) => {
    const [id] = await as(c, "read");
    const body = ReportRenderError.parse(await c.req.json());
    const r = await store.reportRenderError(id, body);
    return c.json(r, r.created ? 201 : 200);
  });

  /** Human pressed "Send to agent". A reviewer sends only their own items. */
  app.post("/:id/send", async (c) => {
    const [id, me] = await as(c, "review");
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
   * Long-poll for the agent CLI: resolves when a feedback batch is sent (or,
   * with `deliverEachComment`, a comment is made), a render error appears (or
   * any feedback changes if `any=1`), or after `timeout` ms with `{timedOut}`.
   *
   * Level-triggered for batches: one sent while no agent was waiting (the
   * agent died, timed out, or had not started) is returned at once with
   * `pending: true`, oldest first. The agent advances the cursor with
   * POST …/delivered once it has the batch, so a crash in between replays it.
   */
  app.get("/:id/wait", async (c) => {
    const [id] = await as(c, "author");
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
    // No await between the check above and subscribing in `wait`: a batch
    // sent from here on reaches the waiter as a live event, one sent before
    // it was already stored.
    const event = await live.wait(id, { timeout, any, signal: c.req.raw.signal });
    return c.json({ timedOut: event === null, pending: false, event });
  });

  /** The agent has the batches up to `through`; later waits will not replay them. */
  app.post("/:id/delivered", async (c) => {
    const [id] = await as(c, "author");
    const { through } = DeliveredBody.parse(await c.req.json());
    const r = await store.markDelivered(id, through);
    broadcast({ type: "session.changed", sessionId: id });
    return c.json(r);
  });

  return app;
}
