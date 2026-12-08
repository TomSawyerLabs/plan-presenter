/**
 * Persistence seam under `SessionStore`.
 *
 * The store owns every rule about sessions (feedback ownership, batches,
 * render errors, baselines); a backend only reads and writes what a session
 * is made of. Values come back as raw JSON (`unknown`): the store validates
 * them, so every backend gets the same checks.
 *
 * Backends: `FsSessionBackend` (session directories on disk, the local host)
 * and the Durable Object backend in `@plan-presenter/cloud`.
 */

import type { BaselineFile, FeedbackFile, SessionManifest } from "@plan-presenter/protocol";

export interface SessionBackend {
  /** One-time setup before first use (create directories, load registries). */
  init?(): Promise<void>;
  /** Where a session lives, as shown to agents: a directory, or a URL. */
  location(id: string): string;
  /** Normalise an `allowedRoots` entry (absolute path on the agent's machine). */
  normaliseRoot(path: string): string;

  listSessionIds(): Promise<string[]>;
  /** Prepare storage for a new session; throws `Conflict` when it exists. */
  createSession(id: string, opts: { dir?: string }): Promise<void>;
  /** Remove a session's storage (or forget it, for directories we did not create). */
  deleteSession(id: string): Promise<void>;

  /** `session.json`, or null when there is no such session. */
  readManifest(id: string): Promise<unknown>;
  writeManifest(id: string, manifest: SessionManifest): Promise<void>;
  /** `feedback.json`, or null when it has not been written yet. */
  readFeedback(id: string): Promise<unknown>;
  writeFeedback(id: string, file: FeedbackFile): Promise<void>;
  /** `baseline.json`, or null when absent or unreadable (it is only a convenience). */
  readBaseline(id: string): Promise<unknown>;
  writeBaseline(id: string, file: BaselineFile): Promise<void>;

  /** Page ids present, in no particular order. */
  listPages(id: string): Promise<string[]>;
  /** A page's MDX source, or null when there is no such page. */
  readPage(id: string, pageId: string): Promise<string | null>;
  writePage(id: string, pageId: string, source: string): Promise<void>;
  /** False when there was no such page. */
  deletePage(id: string, pageId: string): Promise<boolean>;
}

export class NotFound extends Error {
  override name = "NotFound";
}
export class Conflict extends Error {
  override name = "Conflict";
}
/** A viewer tried to touch something that is not theirs, or lacks the role for it. */
export class Forbidden extends Error {
  override name = "Forbidden";
}
