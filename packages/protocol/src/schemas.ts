import { z } from "zod";

// ---------------------------------------------------------------------------
// Identifiers
// ---------------------------------------------------------------------------

/** Session ids are filesystem-safe slugs: lowercase letters, digits, `-`, `_`. */
export const SessionId = z.string().regex(/^[a-z0-9][a-z0-9_-]{0,63}$/);
export type SessionId = z.infer<typeof SessionId>;

/** Page ids are the mdx filename without extension (e.g. `01-overview`). */
export const PageId = z.string().regex(/^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/);
export type PageId = z.infer<typeof PageId>;

// ---------------------------------------------------------------------------
// Session manifest - `session.json` in the session directory (agent-authored)
// ---------------------------------------------------------------------------

export const SessionStatus = z.enum([
  /** Agent is still writing/editing; human may already be looking. */
  "drafting",
  /** Agent asked the human to review. */
  "awaiting-review",
  /** Human pressed "Send to agent" - a feedback batch is ready. */
  "reviewed",
  /** Agent (or human) closed the session. */
  "closed",
]);
export type SessionStatus = z.infer<typeof SessionStatus>;

/**
 * A named reviewer. On the local host: someone the agent invited with a
 * unique URL, whose token identifies them (attribution, not authentication).
 * On a cloud instance: a signed-in user, recorded on first visit, with no
 * token. Either way, feedback they leave is stamped with `{id, name}`.
 */
export const Reviewer = z.object({
  id: z.string(),
  /** URL-safe secret from a local invite link; never shown to other reviewers. Absent in the cloud. */
  token: z.string().min(16).optional(),
  /** Display name; the UI asks for one on first visit if the agent gave none. */
  name: z.string().optional(),
  createdAt: z.iso.datetime(),
  /** Last request made with this reviewer's token. */
  lastSeenAt: z.iso.datetime().optional(),
  /** Set when the reviewer sent a batch or pressed "done". */
  submittedAt: z.iso.datetime().optional(),
});
export type Reviewer = z.infer<typeof Reviewer>;

/** A reviewer as seen by browsers: everything but the token. */
export const ReviewerPublic = Reviewer.omit({ token: true });
export type ReviewerPublic = z.infer<typeof ReviewerPublic>;

/**
 * `GET …/reviewers/me`: the reviewer this request speaks for, and whether
 * they may moderate (edit, resolve, or delete anyone's items: cloud
 * contributors and admins).
 */
export const ReviewerMe = ReviewerPublic.extend({ moderator: z.boolean().default(false) });
export type ReviewerMe = z.infer<typeof ReviewerMe>;

/** Who left a feedback item or reply, when it came through an invite link. */
export const ReviewerRef = z.object({ id: z.string(), name: z.string().optional() });
export type ReviewerRef = z.infer<typeof ReviewerRef>;

/**
 * Manifest schema versions: 1 = original (no `version` field), 2 = adds
 * `reviewers`. Every field added since 1 has a default, so v1 files parse.
 */
export const MANIFEST_VERSION = 2;

export const SessionManifest = z.object({
  version: z.number().int().min(1).default(MANIFEST_VERSION),
  id: SessionId,
  title: z.string().min(1),
  status: SessionStatus.default("drafting"),
  createdAt: z.iso.datetime(),
  updatedAt: z.iso.datetime(),
  /**
   * Absolute directories the UI may ask the host to open in the OS file
   * manager. Anything outside these roots is refused. Usually the project
   * root the agent is working in.
   */
  allowedRoots: z.array(z.string()).default([]),
  /** Explicit page order. Pages not listed are appended alphabetically. */
  pages: z.array(PageId).default([]),
  /** Free-form metadata the agent may attach (thread id, project name, ...). */
  meta: z.record(z.string(), z.unknown()).default({}),
  /** Invited reviewers (`pp invite`). Host-managed; tokens live here. */
  reviewers: z.array(Reviewer).default([]),
});
export type SessionManifest = z.infer<typeof SessionManifest>;

// ---------------------------------------------------------------------------
// Pages & blocks
// ---------------------------------------------------------------------------

/**
 * A block is any element in the rendered page that can be commented on.
 * Ids are assigned at compile time and are stable across edits elsewhere in
 * the document (see `BlockIdAllocator` in ./blocks.ts).
 */
export const BlockInfo = z.object({
  id: z.string(),
  /** mdast node type: paragraph, heading, listItem, code, table, mdxJsxFlowElement, ... */
  type: z.string(),
  /** 1-based source line range in the .mdx file. */
  line: z.object({ start: z.number().int(), end: z.number().int() }),
  /** First ~120 chars of the block's text, for humans and agents to locate it. */
  excerpt: z.string(),
  /**
   * Hash of the block's whole source (whitespace-normalised). Unlike the id it
   * changes on any edit, including JSX expression props such as chart data;
   * the host compares it against the viewer's last send to mark updates.
   */
  hash: z.string().optional(),
  /** Id of the nearest enclosing block (a list item's list, a callout's paragraph's callout). */
  parent: z.string().optional(),
});
export type BlockInfo = z.infer<typeof BlockInfo>;

export const PageFrontmatter = z.looseObject({
  title: z.string().optional(),
  /** Lower sorts first when the manifest doesn't pin an order. */
  order: z.number().optional(),
  /** Use the full window width (for wide `<Embed>` pages such as tables). */
  wide: z.boolean().optional(),
});
export type PageFrontmatter = z.infer<typeof PageFrontmatter>;

export const CompiledPage = z.object({
  sessionId: SessionId,
  id: PageId,
  frontmatter: PageFrontmatter,
  /** Compiled MDX as a function-body module (run in the UI with `@mdx-js/mdx` `run()`). */
  code: z.string(),
  blocks: z.array(BlockInfo),
  /** Hash of the source; the UI uses it to skip redundant re-renders. */
  hash: z.string(),
  /** Compile error, if any. `code` is then a fallback that renders the error. */
  error: z.string().nullable(),
  /**
   * Capitalised JSX names used in the page that are not provided components.
   * The viewer renders placeholders for them; the host reports each as a
   * render error so the page still displays instead of throwing.
   */
  unknownComponents: z.array(z.string()).default([]),
});
export type CompiledPage = z.infer<typeof CompiledPage>;

export const PageSummary = z.object({
  id: PageId,
  title: z.string(),
  openFeedback: z.number().int(),
  /**
   * Blocks the agent changed or added since this viewer last pressed "Send to
   * agent" (innermost changed blocks only). Empty without a baseline.
   */
  changedBlocks: z.array(z.string()).default([]),
  /** The page did not exist when this viewer last sent feedback. */
  isNew: z.boolean().default(false),
});
export type PageSummary = z.infer<typeof PageSummary>;

/** What browsers get: the manifest with reviewer tokens stripped. */
export const SessionSummary = SessionManifest.omit({ reviewers: true }).extend({
  /** Where the session lives: its directory (local host) or its URL (cloud). */
  dir: z.string(),
  /** The group it belongs to (cloud instances only). */
  group: z.string().optional(),
  pageSummaries: z.array(PageSummary),
  openFeedback: z.number().int(),
  /** Batches sent by a human that no `pp wait` has picked up yet. */
  undeliveredBatches: z.number().int().default(0),
  /**
   * The agent's delivery cursor: every batch up to this one has been handed to
   * a `pp wait`. Plumbing, never shown: the UI compares its own last send
   * against it to say whether the agent has that feedback yet.
   */
  deliveredBatch: z.number().int().default(0),
  /**
   * An agent is in `pp wait` on this session right now, so anything sent
   * reaches it at once. Live host state, not stored; it changes with an
   * `agent.waiting` event.
   */
  agentWaiting: z.boolean().default(false),
  /**
   * When this viewer's "changed since" baseline was taken (their last send, or
   * "Mark as read"); null before they have sent anything.
   */
  changesSince: z.iso.datetime().nullable().default(null),
  reviewers: z.array(ReviewerPublic).default([]),
});
export type SessionSummary = z.infer<typeof SessionSummary>;

// ---------------------------------------------------------------------------
// Feedback - `feedback.json` in the session directory (host-owned)
// ---------------------------------------------------------------------------

export const FeedbackKind = z.enum([
  /** General remark. */
  "comment",
  /** Human wants something changed. */
  "change",
  /** Human asks the agent for clarification / more detail. */
  "question",
  /** Human asks the agent to do a follow-up task. */
  "request",
  /** Human explicitly signs off on this block. */
  "approve",
  /** Human rejects this block/idea. */
  "reject",
  /** Answer to an inline <Question> the agent posed in the page. */
  "answer",
  /** Rendering problem reported by the host or the viewer (author "system"); goes to the agent. */
  "error",
]);
export type FeedbackKind = z.infer<typeof FeedbackKind>;

export const FeedbackStatus = z.enum(["open", "acknowledged", "resolved"]);
export type FeedbackStatus = z.infer<typeof FeedbackStatus>;

export const Author = z.enum(["human", "agent", "system"]);
export type Author = z.infer<typeof Author>;

/** Where on the page a feedback item is attached. `null` block = whole page. */
/** An element of an embedded page that the page marked with `data-pp-item`. */
export const EmbedItem = z.object({
  /** The `data-pp-item` value: stable across re-renders of the embedded page. */
  id: z.string().min(1).max(500),
  /** `data-pp-label`, else the element's first text. */
  label: z.string().max(500),
  /** The element's text when the feedback was left, trimmed to ~200 chars. */
  excerpt: z.string().max(1000).default(""),
});
export type EmbedItem = z.infer<typeof EmbedItem>;

export const Anchor = z.object({
  pageId: PageId,
  blockId: z.string().nullable(),
  /** Snapshot of the block at comment time, so the agent can find it in source. */
  block: BlockInfo.nullable(),
  /** Text the human highlighted inside the block, if any. */
  selection: z.string().nullable().default(null),
  /**
   * For `answer` feedback: the <Question id> it answers. For component
   * feedback (charts etc.) the component's `id` prop.
   */
  targetId: z.string().nullable().default(null),
  /**
   * An item inside an embedded page (`<Embed>`): the nearest element marked
   * `data-pp-item` where the human started the feedback. `blockId` is then the
   * embed's block.
   */
  item: EmbedItem.optional(),
});
export type Anchor = z.infer<typeof Anchor>;

export const Reply = z.object({
  id: z.string(),
  author: Author,
  /** Set when a human reply came through a reviewer's invite link. */
  reviewer: ReviewerRef.optional(),
  body: z.string(),
  createdAt: z.iso.datetime(),
});
export type Reply = z.infer<typeof Reply>;

export const Feedback = z.object({
  id: z.string(),
  sessionId: SessionId,
  kind: FeedbackKind,
  status: FeedbackStatus.default("open"),
  author: Author.default("human"),
  /**
   * Which invited reviewer left this (stamped by the host from the request's
   * token). Absent for the owner path and for agent/system items.
   */
  reviewer: ReviewerRef.optional(),
  anchor: Anchor,
  body: z.string(),
  /** Structured payload for `answer` kind (selected option(s), form values). */
  data: z.unknown().optional(),
  createdAt: z.iso.datetime(),
  updatedAt: z.iso.datetime(),
  replies: z.array(Reply).default([]),
  /**
   * Set when the human presses "Send to agent"; groups feedback into batches
   * so `pp wait` can return exactly the new items.
   */
  batch: z.number().int().nullable().default(null),
});
export type Feedback = z.infer<typeof Feedback>;

export const FeedbackFile = z.object({
  version: z.literal(1),
  /** Monotonic; incremented each time the human sends a batch. */
  lastBatch: z.number().int().default(0),
  /**
   * The agent's cursor: every batch up to and including this number has been
   * handed to an agent by `pp wait`. Batches above it were sent while no agent
   * was waiting (it had died, timed out, or not started yet) and are returned
   * by the next wait without blocking.
   */
  deliveredBatch: z.number().int().default(0),
  items: z.array(Feedback).default([]),
});
export type FeedbackFile = z.infer<typeof FeedbackFile>;

/**
 * What one viewer has seen: every page's block hashes at the moment they last
 * pressed "Send to agent" (or "Mark as read"). The UI marks blocks whose hash
 * is not in here as updated, so the human finds the agent's answers in the
 * document instead of in a reply feed.
 */
export const ViewerBaseline = z.object({
  takenAt: z.iso.datetime(),
  pages: z.record(PageId, z.array(z.string())),
});
export type ViewerBaseline = z.infer<typeof ViewerBaseline>;

/** `baseline.json` in the session directory (host-owned). Keyed by `owner` or reviewer id. */
export const BaselineFile = z.object({
  version: z.literal(1),
  viewers: z.record(z.string(), ViewerBaseline).default({}),
});
export type BaselineFile = z.infer<typeof BaselineFile>;

// ---------------------------------------------------------------------------
// API request bodies
// ---------------------------------------------------------------------------

export const CreateFeedback = z.object({
  kind: FeedbackKind,
  anchor: Anchor,
  body: z.string().default(""),
  data: z.unknown().optional(),
  author: Author.default("human"),
});
export type CreateFeedback = z.infer<typeof CreateFeedback>;

export const UpdateFeedback = z.object({
  body: z.string().optional(),
  kind: FeedbackKind.optional(),
  status: FeedbackStatus.optional(),
  data: z.unknown().optional(),
});
export type UpdateFeedback = z.infer<typeof UpdateFeedback>;

export const CreateReply = z.object({
  author: z.enum(["human", "agent"]),
  body: z.string().min(1),
});
export type CreateReply = z.infer<typeof CreateReply>;

export const CreateSession = z.object({
  id: SessionId.optional(),
  title: z.string().min(1),
  allowedRoots: z.array(z.string()).default([]),
  meta: z.record(z.string(), z.unknown()).default({}),
});
export type CreateSession = z.infer<typeof CreateSession>;

export const UpdateSession = z.object({
  title: z.string().min(1).optional(),
  status: SessionStatus.optional(),
  allowedRoots: z.array(z.string()).optional(),
  pages: z.array(PageId).optional(),
  meta: z.record(z.string(), z.unknown()).optional(),
});
export type UpdateSession = z.infer<typeof UpdateSession>;

export const CreateReviewer = z.object({
  name: z.string().trim().min(1).max(80).optional(),
});
export type CreateReviewer = z.infer<typeof CreateReviewer>;

export const UpdateReviewer = z.object({
  name: z.string().trim().min(1).max(80),
});
export type UpdateReviewer = z.infer<typeof UpdateReviewer>;

export const OpenPathRequest = z.object({
  sessionId: SessionId,
  path: z.string().min(1),
});
export type OpenPathRequest = z.infer<typeof OpenPathRequest>;

// ---------------------------------------------------------------------------
// Live events (WebSocket, host -> UI and host -> agent CLI)
// ---------------------------------------------------------------------------

export const LiveEvent = z.discriminatedUnion("type", [
  z.object({ type: z.literal("hello"), hostVersion: z.string() }),
  z.object({ type: z.literal("session.changed"), sessionId: SessionId }),
  z.object({ type: z.literal("session.removed"), sessionId: SessionId }),
  z.object({ type: z.literal("page.changed"), sessionId: SessionId, pageId: PageId }),
  z.object({ type: z.literal("page.removed"), sessionId: SessionId, pageId: PageId }),
  z.object({ type: z.literal("asset.changed"), sessionId: SessionId, path: z.string() }),
  z.object({ type: z.literal("feedback.changed"), sessionId: SessionId, feedbackId: z.string() }),
  z.object({
    type: z.literal("feedback.batch"),
    sessionId: SessionId,
    batch: z.number().int(),
    /** Present when an invited reviewer sent the batch. */
    reviewer: ReviewerRef.optional(),
  }),
  /**
   * An agent started or stopped waiting (`pp wait`) on this session. Gaps
   * between one long-poll and the next do not count as stopping.
   */
  z.object({
    type: z.literal("agent.waiting"),
    sessionId: SessionId,
    waiting: z.boolean(),
  }),
  /** A reviewer pressed "done" without sending new feedback. */
  z.object({
    type: z.literal("reviewer.submitted"),
    sessionId: SessionId,
    reviewer: ReviewerRef,
  }),
  z.object({
    type: z.literal("render.error"),
    sessionId: SessionId,
    pageId: PageId,
    feedbackId: z.string(),
  }),
]);
export type LiveEvent = z.infer<typeof LiveEvent>;

// ---------------------------------------------------------------------------
// Render errors (host compile errors and viewer-side failures). Stored as
// feedback items with author "system" and kind "error"; the agent sees them
// in `pp wait` immediately, the human sees only a short placeholder.
// ---------------------------------------------------------------------------

export const RenderErrorSource = z.enum([
  /** MDX failed to compile on the host. */
  "compile",
  /** The compiled module threw while evaluating in the viewer. */
  "runtime",
  /** A component threw while rendering (e.g. unknown component name). */
  "component",
  "mermaid",
  "chart",
  /** Image/video/audio/data file failed to load. */
  "asset",
]);
export type RenderErrorSource = z.infer<typeof RenderErrorSource>;

export const ReportRenderError = z.object({
  pageId: PageId,
  blockId: z.string().nullable().default(null),
  block: BlockInfo.nullable().default(null),
  targetId: z.string().nullable().default(null),
  source: RenderErrorSource,
  /** One line, what went wrong. */
  message: z.string().min(1),
  /** Longer context (stack, offending source), for the agent only. */
  detail: z.string().nullable().default(null),
});
export type ReportRenderError = z.infer<typeof ReportRenderError>;

/** Shape of `Feedback.data` for kind "error". */
export interface RenderErrorData {
  source: RenderErrorSource;
  detail: string | null;
  /** How many times the same error was reported. */
  count: number;
}
