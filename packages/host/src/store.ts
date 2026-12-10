/**
 * Session store: every rule about sessions (feedback ownership, batches,
 * render errors, "changed since you sent" baselines), over a `SessionBackend`
 * that only persists what a session is made of.
 *
 * Portable: no filesystem or Bun APIs here, so the same store runs in the
 * local Bun host (`FsSessionBackend`) and in a Cloudflare Durable Object.
 */

import {
  BaselineFile,
  CompiledPage,
  Feedback,
  FeedbackFile,
  KNOWN_COMPONENTS,
  MANIFEST_VERSION,
  SessionManifest,
  type Anchor,
  type CreateFeedback,
  type CreateReviewer,
  type CreateSession,
  type PageSummary,
  type RenderErrorData,
  type ReportRenderError,
  type Reviewer,
  type ReviewerPublic,
  type ReviewerRef,
  type SessionSummary,
  type UpdateFeedback,
  type UpdateReviewer,
  type UpdateSession,
  type ViewerBaseline,
  changedBlockIds,
} from "@plan-presenter/protocol";
import { Conflict, Forbidden, NotFound, type SessionBackend } from "./backend.ts";
import { compilePage, hashSource } from "./compile.ts";

export { Conflict, Forbidden, NotFound };

/**
 * Who is making a request, as the store sees it. Absent means the owner path
 * of the local host (no token: full rights, nothing stamped). An invite-link
 * reviewer is a viewer with only their own items; a cloud user is a viewer
 * whose `moderator` flag (contributors and admins) lets them edit, resolve,
 * or delete anyone's items. Feedback a viewer leaves is stamped `{id, name}`.
 */
export interface Viewer {
  id: string;
  name?: string;
  moderator?: boolean;
}

function now(): string {
  return new Date().toISOString();
}

function newId(prefix: string): string {
  return `${prefix}_${crypto.randomUUID().replace(/-/g, "").slice(0, 12)}`;
}

/** 24 random bytes as base64url: 32 chars, safe in a URL without encoding. */
function newToken(): string {
  const bytes = crypto.getRandomValues(new Uint8Array(24));
  return btoa(String.fromCharCode(...bytes))
    .replace(/\+/g, "-")
    .replace(/\//g, "_")
    .replace(/=+$/, "");
}

/** What gets stamped onto feedback: the viewer's id and current name. */
export function reviewerRef(r: Viewer): ReviewerRef {
  return r.name === undefined ? { id: r.id } : { id: r.id, name: r.name };
}

export function publicReviewer({ token: _token, ...rest }: Reviewer): ReviewerPublic {
  return rest;
}

/**
 * Batch numbers above the agent's cursor that carry at least one item, oldest
 * first. A "Send to agent" with nothing pending still bumps `lastBatch`, but
 * an empty batch is nothing to hand over, so it is not counted.
 */
export function undeliveredBatchNumbers(file: FeedbackFile): number[] {
  const set = new Set<number>();
  for (const f of file.items)
    if (f.batch !== null && f.batch > file.deliveredBatch) set.add(f.batch);
  return [...set].sort((a, b) => a - b);
}

/** Ownership rule: a viewer edits only their own items unless they moderate. */
function assertOwner(item: Feedback, viewer: Viewer | undefined, verb: string): void {
  if (viewer && !viewer.moderator && item.reviewer?.id !== viewer.id)
    throw new Forbidden(`reviewer ${viewer.id} may not ${verb} feedback ${item.id}`);
}

export class SessionStore<B extends SessionBackend = SessionBackend> {
  readonly backend: B;
  private compiled = new Map<string, CompiledPage>();
  /** Per-session write chain: every read-modify-write of a session's files runs in turn. */
  private chains = new Map<string, Promise<unknown>>();

  /**
   * Serialise mutations per session. Concurrent writers (viewer feedback,
   * render-error reports, compile-time reports from `summary`) otherwise race
   * on feedback.json and session.json: lost updates and EPERM on Windows.
   * Not re-entrant: never call a locked method from inside another.
   */
  private locked<T>(id: string, fn: () => Promise<T>): Promise<T> {
    const prev = this.chains.get(id) ?? Promise.resolve();
    const next = prev.catch(() => undefined).then(fn);
    this.chains.set(id, next);
    // The caller handles `next`'s rejection; this derived promise must not
    // re-raise it as an unhandled rejection.
    void next
      .finally(() => {
        if (this.chains.get(id) === next) this.chains.delete(id);
      })
      .catch(() => undefined);
    return next;
  }

  constructor(backend: B) {
    this.backend = backend;
  }

  async init(): Promise<void> {
    await this.backend.init?.();
  }

  // ------------------------------------------------------------- sessions

  listSessionIds(): Promise<string[]> {
    return this.backend.listSessionIds();
  }

  async readManifest(id: string): Promise<SessionManifest> {
    const raw = await this.backend.readManifest(id);
    if (raw === null || raw === undefined) throw new NotFound(`session ${id}`);
    const parsed = SessionManifest.safeParse(raw);
    if (!parsed.success) throw new Error(`invalid session.json for ${id}: ${parsed.error.message}`);
    return parsed.data;
  }

  private writeManifest(m: SessionManifest): Promise<void> {
    return this.backend.writeManifest(m.id, m);
  }

  async createSession(input: CreateSession, opts: { dir?: string } = {}): Promise<SessionManifest> {
    const id = input.id ?? newId("s").replace("_", "-");
    await this.backend.createSession(id, opts);
    const ts = now();
    const manifest: SessionManifest = {
      version: MANIFEST_VERSION,
      id,
      title: input.title,
      status: "drafting",
      createdAt: ts,
      updatedAt: ts,
      allowedRoots: input.allowedRoots.map((r) => this.backend.normaliseRoot(r)),
      pages: [],
      meta: input.meta,
      reviewers: [],
    };
    await this.writeManifest(manifest);
    await this.writeFeedbackFile(id, { version: 1, lastBatch: 0, deliveredBatch: 0, items: [] });
    return manifest;
  }

  updateSession(id: string, patch: UpdateSession): Promise<SessionManifest> {
    return this.locked(id, () => this.applySessionPatch(id, patch));
  }

  private async applySessionPatch(id: string, patch: UpdateSession): Promise<SessionManifest> {
    const m = await this.readManifest(id);
    const next: SessionManifest = {
      ...m,
      ...(patch.title !== undefined && { title: patch.title }),
      ...(patch.status !== undefined && { status: patch.status }),
      ...(patch.allowedRoots !== undefined && {
        allowedRoots: patch.allowedRoots.map((r) => this.backend.normaliseRoot(r)),
      }),
      ...(patch.pages !== undefined && { pages: patch.pages }),
      ...(patch.meta !== undefined && { meta: { ...m.meta, ...patch.meta } }),
      updatedAt: now(),
    };
    await this.writeManifest(next);
    return next;
  }

  async deleteSession(id: string): Promise<void> {
    await this.backend.deleteSession(id);
    for (const key of this.compiled.keys()) if (key.startsWith(`${id}/`)) this.compiled.delete(key);
  }

  /**
   * The session as one viewer sees it (undefined: the owner path). Only the
   * "changed since you sent" fields differ between viewers.
   */
  async summary(id: string, viewer?: Viewer): Promise<SessionSummary> {
    const m = await this.readManifest(id);
    const pageIds = await this.listPageIds(id);
    const fb = await this.readFeedbackFile(id);
    const baseline = (await this.readBaselineFile(id)).viewers[viewerKey(viewer)];
    const open = fb.items.filter((f) => f.status === "open");
    const pageSummaries: PageSummary[] = [];
    for (const pid of pageIds) {
      const page = await this.getPage(id, pid);
      const seen = baseline?.pages[pid];
      pageSummaries.push({
        id: pid,
        title: page.frontmatter.title ?? titleFromId(pid),
        openFeedback: open.filter((f) => f.anchor.pageId === pid).length,
        // A brand-new page is one update, not one per block.
        changedBlocks: seen ? changedBlockIds(page.blocks, new Set(seen)) : [],
        isNew: baseline !== undefined && seen === undefined,
      });
    }
    return {
      ...m,
      dir: this.backend.location(id),
      pageSummaries,
      openFeedback: open.length,
      undeliveredBatches: undeliveredBatchNumbers(fb).length,
      deliveredBatch: fb.deliveredBatch,
      // Live state the store cannot see; the HTTP host fills it in.
      agentWaiting: false,
      changesSince: baseline?.takenAt ?? null,
      // Browsers get the list but never the tokens.
      reviewers: m.reviewers.map(publicReviewer),
    };
  }

  // ------------------------------------------------------------ reviewers

  async listReviewers(id: string): Promise<Reviewer[]> {
    return (await this.readManifest(id)).reviewers;
  }

  /** Resolve an invite token for a session; null when it is not one of ours. */
  async findReviewerByToken(id: string, token: string): Promise<Reviewer | null> {
    const m = await this.readManifest(id);
    return m.reviewers.find((r) => r.token !== undefined && r.token === token) ?? null;
  }

  /**
   * The reviewer record for a signed-in viewer (cloud), created on first
   * visit without a token: identity comes from the sign-in, not a link. Marks
   * them seen, keeps the name current (including on their existing feedback),
   * and records an initial diff baseline on first non-empty visit so later
   * edits show up as updated even if they never pressed "done".
   */
  async ensureReviewer(id: string, viewer: Viewer): Promise<Reviewer> {
    const key = viewerKey(viewer);
    const hasBaseline = (await this.readBaselineFile(id)).viewers[key] !== undefined;
    // Compiling pages may take the lock (render-error bookkeeping), so snapshot first.
    const snapshot = hasBaseline ? null : await this.snapshotBlocks(id);
    return this.locked(id, async () => {
      const m = await this.readManifest(id);
      const ts = now();
      let r = m.reviewers.find((x) => x.id === viewer.id);
      if (!r) {
        r = { id: viewer.id, createdAt: ts };
        m.reviewers.push(r);
      }
      const renamed = viewer.name !== undefined && r.name !== viewer.name;
      if (viewer.name !== undefined) r.name = viewer.name;
      r.lastSeenAt = ts;
      await this.writeManifest(m);
      if (renamed) await this.renameInFeedbackUnlocked(id, viewer.id, reviewerRef(r));
      if (
        snapshot &&
        Object.keys(snapshot.pages).length > 0 &&
        (await this.readBaselineFile(id)).viewers[key] === undefined
      ) {
        await this.writeBaselineUnlocked(id, key, snapshot);
      }
      return r;
    });
  }

  /** A local invite: a reviewer with a fresh link token. */
  createReviewer(id: string, input: CreateReviewer): Promise<Reviewer & { token: string }> {
    return this.locked(id, async () => {
      const m = await this.readManifest(id);
      const ts = now();
      const reviewer: Reviewer & { token: string } = {
        id: newId("rv"),
        token: newToken(),
        ...(input.name !== undefined && { name: input.name }),
        createdAt: ts,
      };
      m.reviewers.push(reviewer);
      m.updatedAt = ts;
      await this.writeManifest(m);
      return reviewer;
    });
  }

  /**
   * Rename a reviewer. The name is copied onto their existing feedback and
   * replies too, so feedback.json stays self-describing for agents reading it
   * directly.
   */
  updateReviewer(id: string, reviewerId: string, patch: UpdateReviewer): Promise<Reviewer> {
    return this.locked(id, async () => {
      const m = await this.readManifest(id);
      const r = m.reviewers.find((x) => x.id === reviewerId);
      if (!r) throw new NotFound(`reviewer ${reviewerId}`);
      r.name = patch.name;
      m.updatedAt = now();
      await this.writeManifest(m);
      await this.renameInFeedbackUnlocked(id, reviewerId, reviewerRef(r));
      return r;
    });
  }

  private async renameInFeedbackUnlocked(
    id: string,
    reviewerId: string,
    ref: ReviewerRef,
  ): Promise<void> {
    const file = await this.readFeedbackFile(id);
    let changed = false;
    for (const f of file.items) {
      if (f.reviewer?.id === reviewerId) {
        f.reviewer = ref;
        changed = true;
      }
      for (const rep of f.replies) {
        if (rep.reviewer?.id === reviewerId) {
          rep.reviewer = ref;
          changed = true;
        }
      }
    }
    if (changed) await this.writeFeedbackFile(id, file);
  }

  /** Record that a reviewer opened their link (writes only lastSeenAt). */
  markReviewerSeen(id: string, reviewerId: string): Promise<void> {
    return this.locked(id, () => this.touch(id, { reviewerId }));
  }

  // ---------------------------------------------------------------- pages

  async listPageIds(id: string): Promise<string[]> {
    const m = await this.readManifest(id);
    const ids = await this.backend.listPages(id);
    // Manifest order first, then remaining by frontmatter.order, then name.
    const pinned = m.pages.filter((p) => ids.includes(p));
    const rest = ids.filter((p) => !pinned.includes(p));
    const withOrder = await Promise.all(
      rest.map(async (pid) => ({
        pid,
        order: (await this.getPage(id, pid)).frontmatter.order ?? Infinity,
      })),
    );
    withOrder.sort((a, b) => a.order - b.order || a.pid.localeCompare(b.pid));
    return [...pinned, ...withOrder.map((w) => w.pid)];
  }

  async readPageSource(id: string, pageId: string): Promise<string> {
    const source = await this.backend.readPage(id, pageId);
    if (source === null) throw new NotFound(`page ${id}/${pageId}`);
    return source;
  }

  async getPage(id: string, pageId: string): Promise<CompiledPage> {
    const source = await this.readPageSource(id, pageId);
    const key = `${id}/${pageId}`;
    const cached = this.compiled.get(key);
    const hash = hashSource(source);
    if (cached && cached.hash === hash) return cached;
    const result = await compilePage(source, `${pageId}.mdx`);
    const page: CompiledPage = {
      sessionId: id,
      id: pageId,
      frontmatter: result.frontmatter,
      code: result.code,
      blocks: result.blocks,
      hash,
      error: result.error,
      unknownComponents: result.unknownComponents.map((u) => u.name),
    };
    this.compiled.set(key, page);
    // The content changed (or this is the first compile since start): every
    // earlier render error for this page is stale. Viewer-side ones come back
    // on the next render if they still apply. This does not depend on the file
    // watcher, so a write the watcher missed still clears its errors here.
    await this.resolveRenderErrors(id, pageId);
    // Compile problems go straight to the agent as system feedback.
    if (result.error) {
      await this.reportRenderError(id, {
        pageId,
        blockId: null,
        block: null,
        targetId: null,
        source: "compile",
        message: result.error,
        detail: null,
      });
    }
    for (const u of result.unknownComponents) {
      const block =
        result.blocks.find((b) => b.line.start <= u.line && u.line <= b.line.end) ?? null;
      await this.reportRenderError(id, {
        pageId,
        blockId: block?.id ?? null,
        block,
        targetId: null,
        source: "component",
        message: `Unknown component <${u.name}> (line ${u.line}). Available: ${KNOWN_COMPONENTS.join(", ")}`,
        detail: null,
      });
    }
    return page;
  }

  async writePage(id: string, pageId: string, source: string): Promise<void> {
    await this.readManifest(id);
    await this.backend.writePage(id, pageId, source);
    this.compiled.delete(`${id}/${pageId}`);
  }

  async deletePage(id: string, pageId: string): Promise<void> {
    if (!(await this.backend.deletePage(id, pageId))) throw new NotFound(`page ${id}/${pageId}`);
    this.compiled.delete(`${id}/${pageId}`);
  }

  invalidatePage(id: string, pageId: string): void {
    this.compiled.delete(`${id}/${pageId}`);
  }

  // ------------------------------------------------------------- feedback

  async readFeedbackFile(id: string): Promise<FeedbackFile> {
    const raw = await this.backend.readFeedback(id);
    if (raw === null || raw === undefined) {
      if ((await this.backend.readManifest(id)) === null) throw new NotFound(`session ${id}`);
      return { version: 1, lastBatch: 0, deliveredBatch: 0, items: [] };
    }
    const parsed = FeedbackFile.safeParse(raw);
    if (!parsed.success)
      throw new Error(`invalid feedback.json for ${id}: ${parsed.error.message}`);
    return parsed.data;
  }

  private async writeFeedbackFile(id: string, file: FeedbackFile): Promise<void> {
    await this.backend.writeFeedback(id, file);
  }

  async listFeedback(
    id: string,
    filter: {
      pageId?: string;
      status?: string;
      batch?: number;
      since?: number;
      kind?: string;
      author?: string;
    } = {},
  ): Promise<Feedback[]> {
    const file = await this.readFeedbackFile(id);
    return file.items.filter(
      (f) =>
        (filter.pageId === undefined || f.anchor.pageId === filter.pageId) &&
        (filter.status === undefined || f.status === filter.status) &&
        (filter.kind === undefined || f.kind === filter.kind) &&
        (filter.author === undefined || f.author === filter.author) &&
        (filter.batch === undefined || f.batch === filter.batch) &&
        (filter.since === undefined || (f.batch !== null && f.batch > filter.since)),
    );
  }

  // --------------------------------------------------------- render errors

  /**
   * Called after a render error is created or reopened (not on repeats of an
   * already-open error). The app uses it to wake `pp wait` and refresh the UI.
   */
  onRenderError: ((item: Feedback, created: boolean) => void) | null = null;

  /**
   * Record a rendering problem as system feedback. Deduplicated on
   * page + block + source + message: a repeat bumps `data.count`; a repeat of
   * a resolved error reopens it.
   */
  reportRenderError(
    id: string,
    input: ReportRenderError,
  ): Promise<{ item: Feedback; created: boolean; reopened: boolean }> {
    return this.locked(id, () => this.reportRenderErrorUnlocked(id, input));
  }

  private async reportRenderErrorUnlocked(
    id: string,
    input: ReportRenderError,
  ): Promise<{ item: Feedback; created: boolean; reopened: boolean }> {
    const file = await this.readFeedbackFile(id);
    // Viewer reports carry only a block id; fill in the snapshot (lines, excerpt)
    // from the compiled page so the agent gets a location.
    if (!input.block && input.blockId) {
      const cached = this.compiled.get(`${id}/${input.pageId}`);
      input = { ...input, block: cached?.blocks.find((b) => b.id === input.blockId) ?? null };
    }
    const ts = now();
    const existing = file.items.find(
      (f) =>
        f.author === "system" &&
        f.kind === "error" &&
        f.anchor.pageId === input.pageId &&
        f.anchor.blockId === input.blockId &&
        (f.data as RenderErrorData | undefined)?.source === input.source &&
        f.body === input.message,
    );
    if (existing) {
      const data = (existing.data as RenderErrorData | undefined) ?? {
        source: input.source,
        detail: null,
        count: 0,
      };
      const reopened = existing.status === "resolved";
      if (!existing.anchor.block && input.block) existing.anchor.block = input.block;
      existing.data = { ...data, detail: input.detail ?? data.detail, count: data.count + 1 };
      existing.status = "open";
      existing.updatedAt = ts;
      await this.writeFeedbackFile(id, file);
      if (reopened) {
        await this.touch(id);
        this.onRenderError?.(existing, false);
      }
      return { item: existing, created: false, reopened };
    }
    const data: RenderErrorData = { source: input.source, detail: input.detail, count: 1 };
    const item: Feedback = Feedback.parse({
      id: newId("err"),
      sessionId: id,
      kind: "error",
      status: "open",
      author: "system",
      anchor: {
        pageId: input.pageId,
        blockId: input.blockId,
        block: input.block,
        selection: null,
        targetId: input.targetId,
      },
      body: input.message,
      data,
      createdAt: ts,
      updatedAt: ts,
      replies: [],
      batch: null,
    });
    file.items.push(item);
    await this.writeFeedbackFile(id, file);
    await this.touch(id);
    this.onRenderError?.(item, true);
    return { item, created: true, reopened: false };
  }

  /** Resolve open render errors for a page (all sources, or only the given ones). */
  resolveRenderErrors(id: string, pageId: string, sources?: string[]): Promise<number> {
    return this.locked(id, () => this.resolveRenderErrorsUnlocked(id, pageId, sources));
  }

  private async resolveRenderErrorsUnlocked(
    id: string,
    pageId: string,
    sources?: string[],
  ): Promise<number> {
    const file = await this.readFeedbackFile(id);
    let n = 0;
    for (const f of file.items) {
      if (f.author !== "system" || f.kind !== "error" || f.status === "resolved") continue;
      if (f.anchor.pageId !== pageId) continue;
      const src = (f.data as RenderErrorData | undefined)?.source;
      if (sources && (!src || !sources.includes(src))) continue;
      f.status = "resolved";
      f.updatedAt = now();
      n++;
    }
    if (n > 0) await this.writeFeedbackFile(id, file);
    return n;
  }

  /**
   * The optional `reviewer` on the mutators below is the viewer making the
   * request (an invite-token holder, or a signed-in cloud user). With one, new
   * items/replies are stamped with `{id, name}`, edits and deletes are limited
   * to their own items unless they moderate, and "send" batches only their
   * items. Without one (the owner path) behaviour is unchanged.
   */
  createFeedback(id: string, input: CreateFeedback, reviewer?: Viewer): Promise<Feedback> {
    return this.locked(id, () => this.createFeedbackUnlocked(id, input, reviewer));
  }

  private async createFeedbackUnlocked(
    id: string,
    input: CreateFeedback,
    reviewer?: Viewer,
  ): Promise<Feedback> {
    const file = await this.readFeedbackFile(id);
    const ts = now();
    const item: Feedback = Feedback.parse({
      id: newId("fb"),
      sessionId: id,
      kind: input.kind,
      status: "open",
      author: input.author,
      ...(reviewer && input.author === "human" && { reviewer: reviewerRef(reviewer) }),
      anchor: input.anchor as Anchor,
      body: input.body,
      data: input.data,
      createdAt: ts,
      updatedAt: ts,
      replies: [],
      batch: null,
    });
    file.items.push(item);
    await this.writeFeedbackFile(id, file);
    await this.touch(id, reviewer && { reviewerId: reviewer.id });
    return item;
  }

  updateFeedback(
    id: string,
    feedbackId: string,
    patch: UpdateFeedback,
    reviewer?: Viewer,
  ): Promise<Feedback> {
    return this.locked(id, () => this.updateFeedbackUnlocked(id, feedbackId, patch, reviewer));
  }

  private async updateFeedbackUnlocked(
    id: string,
    feedbackId: string,
    patch: UpdateFeedback,
    reviewer?: Viewer,
  ): Promise<Feedback> {
    const file = await this.readFeedbackFile(id);
    const item = file.items.find((f) => f.id === feedbackId);
    if (!item) throw new NotFound(`feedback ${feedbackId}`);
    assertOwner(item, reviewer, "edit");
    if (patch.body !== undefined) item.body = patch.body;
    if (patch.kind !== undefined) item.kind = patch.kind;
    if (patch.status !== undefined) item.status = patch.status;
    if (patch.data !== undefined) item.data = patch.data;
    item.updatedAt = now();
    await this.writeFeedbackFile(id, file);
    await this.touch(id, reviewer && { reviewerId: reviewer.id });
    return item;
  }

  deleteFeedback(id: string, feedbackId: string, reviewer?: Viewer): Promise<void> {
    return this.locked(id, async () => {
      const file = await this.readFeedbackFile(id);
      const idx = file.items.findIndex((f) => f.id === feedbackId);
      if (idx < 0) throw new NotFound(`feedback ${feedbackId}`);
      assertOwner(file.items[idx]!, reviewer, "delete");
      file.items.splice(idx, 1);
      await this.writeFeedbackFile(id, file);
      if (reviewer) await this.touch(id, { reviewerId: reviewer.id });
    });
  }

  addReply(
    id: string,
    feedbackId: string,
    author: "human" | "agent",
    body: string,
    reviewer?: Viewer,
  ): Promise<Feedback> {
    return this.locked(id, () => this.addReplyUnlocked(id, feedbackId, author, body, reviewer));
  }

  private async addReplyUnlocked(
    id: string,
    feedbackId: string,
    author: "human" | "agent",
    body: string,
    reviewer?: Viewer,
  ): Promise<Feedback> {
    const file = await this.readFeedbackFile(id);
    const item = file.items.find((f) => f.id === feedbackId);
    if (!item) throw new NotFound(`feedback ${feedbackId}`);
    // Replies are conversation, not edits: a reviewer may reply on anyone's item.
    item.replies.push({
      id: newId("r"),
      author,
      ...(reviewer && author === "human" && { reviewer: reviewerRef(reviewer) }),
      body,
      createdAt: now(),
    });
    if (author === "agent" && item.status === "open") item.status = "acknowledged";
    item.updatedAt = now();
    await this.writeFeedbackFile(id, file);
    await this.touch(id, reviewer && { reviewerId: reviewer.id });
    return item;
  }

  /**
   * "Send to agent": stamp every un-batched item with a new batch number and
   * flip the session to `reviewed`. Returns the batch number and its items.
   * For a reviewer, only their own pending items go.
   */
  async sendBatch(id: string, reviewer?: Viewer): Promise<{ batch: number; items: Feedback[] }> {
    // What the human is looking at as they send: the agent's edits from here
    // on are what the viewer gets highlighted. Compiling may itself take the
    // lock (render-error bookkeeping), so snapshot before entering it.
    const snapshot = await this.snapshotBlocks(id);
    return this.locked(id, async () => {
      await this.writeBaselineUnlocked(id, viewerKey(reviewer), snapshot);
      const file = await this.readFeedbackFile(id);
      // System-reported render errors reach the agent on their own; they are
      // never part of a human batch.
      const pending = file.items.filter(
        (f) =>
          f.batch === null &&
          f.author !== "system" &&
          (!reviewer || f.reviewer?.id === reviewer.id),
      );
      const batch = file.lastBatch + 1;
      for (const f of pending) f.batch = batch;
      file.lastBatch = batch;
      await this.writeFeedbackFile(id, file);
      // Only the solo owner path flips the whole session to `reviewed`; in
      // multi-user reviews, one reviewer finishing shouldn't change the
      // session status for everyone else.
      if (!reviewer) await this.applySessionPatch(id, { status: "reviewed" });
      else await this.touch(id, { reviewerId: reviewer.id });
      return { batch, items: pending };
    });
  }

  /**
   * Hand one item to the agent on its own (cloud: every comment, edit, and
   * reply goes as it happens): stamp it with a new batch number, so `pp wait`
   * returns it, now or on the next wait. Re-stamping an item already
   * delivered delivers it again with its current text and replies.
   */
  deliver(id: string, feedbackId: string): Promise<number> {
    return this.locked(id, async () => {
      const file = await this.readFeedbackFile(id);
      const item = file.items.find((f) => f.id === feedbackId);
      if (!item) throw new NotFound(`feedback ${feedbackId}`);
      const batch = file.lastBatch + 1;
      item.batch = batch;
      file.lastBatch = batch;
      await this.writeFeedbackFile(id, file);
      return batch;
    });
  }

  /**
   * "Mark as read": the viewer has seen the agent's updates, so the current
   * pages become their baseline and nothing is highlighted until the next edit.
   */
  async markSeen(id: string, viewer?: Viewer): Promise<void> {
    const snapshot = await this.snapshotBlocks(id);
    await this.locked(id, () => this.writeBaselineUnlocked(id, viewerKey(viewer), snapshot));
  }

  /** Every page's block content hashes, as a baseline for one viewer. */
  private async snapshotBlocks(id: string): Promise<ViewerBaseline> {
    const pages: Record<string, string[]> = {};
    for (const pid of await this.listPageIds(id)) {
      const page = await this.getPage(id, pid);
      // A page that failed to compile has no blocks to record. Left out, it
      // shows as new once fixed, which is right: the viewer never saw it render.
      if (page.error) continue;
      pages[pid] = [...new Set(page.blocks.flatMap((b) => (b.hash ? [b.hash] : [])))];
    }
    return { takenAt: now(), pages };
  }

  async readBaselineFile(id: string): Promise<BaselineFile> {
    // Only ever a convenience for the viewer: a bad file means "nothing highlighted".
    const parsed = BaselineFile.safeParse(await this.backend.readBaseline(id));
    return parsed.success ? parsed.data : { version: 1, viewers: {} };
  }

  private async writeBaselineUnlocked(
    id: string,
    key: string,
    baseline: ViewerBaseline,
  ): Promise<void> {
    const file = await this.readBaselineFile(id);
    file.viewers[key] = baseline;
    await this.backend.writeBaseline(id, file);
  }

  /**
   * The oldest batch no `pp wait` has picked up yet, with the reviewer who
   * sent it, or null when the agent is caught up. Lets `wait` answer at once
   * for feedback that arrived while no agent was listening.
   */
  async nextUndeliveredBatch(
    id: string,
  ): Promise<{ batch: number; reviewer: ReviewerRef | null } | null> {
    const file = await this.readFeedbackFile(id);
    const batch = undeliveredBatchNumbers(file)[0];
    if (batch === undefined) return null;
    const first = file.items.find((f) => f.batch === batch);
    return { batch, reviewer: first?.reviewer ?? null };
  }

  /**
   * Advance the agent's cursor: batches up to `through` have been handed to an
   * agent. Never moves backwards and never past the last batch sent.
   */
  markDelivered(id: string, through: number): Promise<{ deliveredBatch: number }> {
    return this.locked(id, async () => {
      const file = await this.readFeedbackFile(id);
      const next = Math.max(file.deliveredBatch, Math.min(through, file.lastBatch));
      if (next !== file.deliveredBatch) {
        file.deliveredBatch = next;
        await this.writeFeedbackFile(id, file);
      }
      return { deliveredBatch: next };
    });
  }

  /** Bump updatedAt; with `mark`, also record that a reviewer was here. */
  private async touch(id: string, mark?: { reviewerId: string }): Promise<void> {
    try {
      const m = await this.readManifest(id);
      const ts = now();
      m.updatedAt = ts;
      const r = mark && m.reviewers.find((x) => x.id === mark.reviewerId);
      if (r) r.lastSeenAt = ts;
      await this.writeManifest(m);
    } catch {
      /* session may be mid-delete */
    }
  }
}

/** Baseline key: the viewer's id, or "owner" for the tokenless path. */
function viewerKey(viewer: Viewer | undefined): string {
  return viewer ? `reviewer:${viewer.id}` : "owner";
}

export function titleFromId(pageId: string): string {
  return (
    pageId
      .replace(/^\d+[-_.]?/, "")
      .replace(/[-_]+/g, " ")
      .replace(/\b\w/g, (c) => c.toUpperCase()) || pageId
  );
}
