/**
 * `SessionBackend` over a Durable Object's SQLite storage. One DO holds one
 * session, so every method checks it is asked about that session.
 *
 * Feedback is stored one row per item. `SessionStore` hands over the whole
 * file on every write; this backend keeps the last state it read or wrote
 * and writes only the items that changed, so a write stays small however
 * long the session's history gets.
 */

import { Conflict, NotFound, type SessionBackend } from "@plan-presenter/host/core";
import type { BaselineFile, FeedbackFile, SessionManifest } from "@plan-presenter/protocol";

const SCHEMA = `
CREATE TABLE IF NOT EXISTS meta (key TEXT PRIMARY KEY, value TEXT NOT NULL);
CREATE TABLE IF NOT EXISTS feedback (id TEXT PRIMARY KEY, seq INTEGER NOT NULL, json TEXT NOT NULL);
CREATE INDEX IF NOT EXISTS feedback_seq ON feedback (seq);
CREATE TABLE IF NOT EXISTS pages (id TEXT PRIMARY KEY, source TEXT NOT NULL);
`;

/** The feedback file minus its items (stored in `meta`). */
type FeedbackHead = Omit<FeedbackFile, "items">;

export class DoSessionBackend implements SessionBackend {
  private sql: SqlStorage;
  /** id -> [seq, json] as stored; null until first loaded. */
  private rows: Map<string, [number, string]> | null = null;

  constructor(private storage: DurableObjectStorage) {
    this.sql = storage.sql;
    this.sql.exec(SCHEMA);
  }

  /** The session this object holds, or null before `createSession`. */
  sessionId(): string | null {
    return this.getMeta("id");
  }

  private assert(id: string): void {
    if (this.sessionId() !== id) throw new NotFound(`session ${id}`);
  }

  private getMeta(key: string): string | null {
    const r = this.sql
      .exec<{ value: string }>("SELECT value FROM meta WHERE key = ?", key)
      .toArray();
    return r[0]?.value ?? null;
  }

  private setMeta(key: string, value: string): void {
    this.sql.exec(
      "INSERT INTO meta (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value",
      key,
      value,
    );
  }

  private readMetaJson(id: string, key: string): unknown {
    if (this.sessionId() !== id) return null;
    const v = this.getMeta(key);
    return v === null ? null : JSON.parse(v);
  }

  /** Base URL of the instance (`https://host`), recorded when the session is created. */
  setOrigin(origin: string): void {
    this.setMeta("origin", origin);
  }

  location(id: string): string {
    const origin = this.getMeta("origin");
    if (!origin) throw new Error(`session ${id} has no origin recorded`);
    return `${origin}/#/s/${encodeURIComponent(id)}`;
  }

  /** `allowedRoots` name folders on the agent's machine; kept as given. */
  normaliseRoot(path: string): string {
    return path;
  }

  async listSessionIds(): Promise<string[]> {
    const id = this.sessionId();
    return id ? [id] : [];
  }

  async createSession(id: string, _opts: { dir?: string }): Promise<void> {
    const existing = this.sessionId();
    if (existing !== null) throw new Conflict(`session ${existing} exists`);
    this.setMeta("id", id);
  }

  async deleteSession(id: string): Promise<void> {
    this.assert(id);
    this.rows = null;
    await this.storage.deleteAll();
    // deleteAll drops the tables too; recreate them so the object stays usable.
    this.sql.exec(SCHEMA);
  }

  async readManifest(id: string): Promise<unknown> {
    return this.readMetaJson(id, "manifest");
  }

  async writeManifest(id: string, manifest: SessionManifest): Promise<void> {
    this.assert(id);
    this.setMeta("manifest", JSON.stringify(manifest));
  }

  async readFeedback(id: string): Promise<unknown> {
    const head = this.readMetaJson(id, "feedback") as FeedbackHead | null;
    if (!head) return null;
    const rows = this.loadRows();
    const items = [...rows.values()]
      .sort((a, b) => a[0] - b[0])
      .map(([, json]) => JSON.parse(json));
    return { ...head, items };
  }

  async writeFeedback(id: string, file: FeedbackFile): Promise<void> {
    this.assert(id);
    const { items, ...head } = file;
    const rows = this.loadRows();
    // Existing items keep their sequence number; new ones go after them. If
    // that no longer matches the file's order, renumber everything.
    let next = 1;
    for (const [seq] of rows.values()) next = Math.max(next, seq + 1);
    let last = -Infinity;
    let ordered = true;
    const planned = items.map((item) => {
      const prev = rows.get(item.id);
      const seq = prev ? prev[0] : next++;
      if (seq <= last) ordered = false;
      last = seq;
      return { id: item.id, seq, json: JSON.stringify(item) };
    });
    if (!ordered) planned.forEach((p, i) => (p.seq = i + 1));
    const upserts = planned.filter((p) => {
      const prev = rows.get(p.id);
      return !prev || prev[0] !== p.seq || prev[1] !== p.json;
    });
    const keep = new Set(planned.map((p) => p.id));
    const deletes = [...rows.keys()].filter((fid) => !keep.has(fid));

    this.storage.transactionSync(() => {
      this.setMeta("feedback", JSON.stringify(head));
      for (const p of upserts)
        this.sql.exec(
          `INSERT INTO feedback (id, seq, json) VALUES (?, ?, ?)
           ON CONFLICT(id) DO UPDATE SET seq = excluded.seq, json = excluded.json`,
          p.id,
          p.seq,
          p.json,
        );
      for (const fid of deletes) this.sql.exec("DELETE FROM feedback WHERE id = ?", fid);
    });
    // Only after the transaction committed: the cache mirrors storage.
    for (const p of upserts) rows.set(p.id, [p.seq, p.json]);
    for (const fid of deletes) rows.delete(fid);
  }

  private loadRows(): Map<string, [number, string]> {
    if (!this.rows) {
      this.rows = new Map();
      for (const r of this.sql.exec<{ id: string; seq: number; json: string }>(
        "SELECT id, seq, json FROM feedback",
      ))
        this.rows.set(r.id, [r.seq, r.json]);
    }
    return this.rows;
  }

  async readBaseline(id: string): Promise<unknown> {
    try {
      return this.readMetaJson(id, "baseline");
    } catch {
      return null;
    }
  }

  async writeBaseline(id: string, file: BaselineFile): Promise<void> {
    this.assert(id);
    this.setMeta("baseline", JSON.stringify(file));
  }

  async listPages(id: string): Promise<string[]> {
    if (this.sessionId() !== id) return [];
    return this.sql
      .exec<{ id: string }>("SELECT id FROM pages")
      .toArray()
      .map((r) => r.id);
  }

  async readPage(id: string, pageId: string): Promise<string | null> {
    if (this.sessionId() !== id) return null;
    const r = this.sql
      .exec<{ source: string }>("SELECT source FROM pages WHERE id = ?", pageId)
      .toArray();
    return r[0]?.source ?? null;
  }

  async writePage(id: string, pageId: string, source: string): Promise<void> {
    this.assert(id);
    this.sql.exec(
      "INSERT INTO pages (id, source) VALUES (?, ?) ON CONFLICT(id) DO UPDATE SET source = excluded.source",
      pageId,
      source,
    );
  }

  async deletePage(id: string, pageId: string): Promise<boolean> {
    this.assert(id);
    return this.sql.exec("DELETE FROM pages WHERE id = ?", pageId).rowsWritten > 0;
  }
}
