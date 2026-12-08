/**
 * Filesystem backend: a root directory of session folders plus a registry of
 * externally-located sessions.
 *
 *   <root>/
 *     registry.json            { external: { "<id>": "<abs dir>" } }
 *     <id>/                    a session (see layout below)
 *
 *   <session dir>/
 *     session.json             SessionManifest (agent-authored, host updates status/updatedAt)
 *     pages/*.mdx              one page per file; id = filename sans extension
 *     assets/**                images, video, data files; served read-only
 *     feedback.json            FeedbackFile (host-owned)
 *     baseline.json            BaselineFile: what each viewer had seen at their last send (host-owned)
 *
 * Feedback is persisted to disk on every change so an agent can read it
 * directly (`cat feedback.json`) even if the host dies.
 */

import { mkdir, readdir, readFile, rename, rm, stat, writeFile } from "node:fs/promises";
import { existsSync } from "node:fs";
import { join, resolve } from "node:path";
import { SessionManifest, type BaselineFile, type FeedbackFile } from "@plan-presenter/protocol";
import { Conflict, NotFound, type SessionBackend } from "./backend.ts";

interface Registry {
  external: Record<string, string>;
}

const PAGE_EXT = /\.mdx?$/i;

async function writeJsonAtomic(path: string, value: unknown): Promise<void> {
  const tmp = `${path}.${process.pid}.${Date.now()}.tmp`;
  await writeFile(tmp, JSON.stringify(value, null, 2) + "\n", "utf8");
  // Windows refuses to replace a file that another handle (watcher, AV, a
  // reader) has open for a moment; retry briefly before giving up.
  for (let attempt = 0; ; attempt++) {
    try {
      await rename(tmp, path);
      return;
    } catch (err) {
      const code = (err as { code?: string }).code;
      if ((code === "EPERM" || code === "EBUSY" || code === "EACCES") && attempt < 8) {
        await Bun.sleep(15 * (attempt + 1));
        continue;
      }
      await rm(tmp, { force: true });
      throw err;
    }
  }
}

async function readJson(path: string): Promise<unknown> {
  if (!existsSync(path)) return null;
  return JSON.parse(await readFile(path, "utf8"));
}

export class FsSessionBackend implements SessionBackend {
  readonly root: string;
  private registry: Registry = { external: {} };

  constructor(root: string) {
    this.root = resolve(root);
  }

  async init(): Promise<void> {
    await mkdir(this.root, { recursive: true });
    const p = join(this.root, "registry.json");
    if (existsSync(p)) {
      try {
        const raw = JSON.parse(await readFile(p, "utf8")) as Partial<Registry>;
        this.registry = { external: raw.external ?? {} };
      } catch {
        this.registry = { external: {} };
      }
    }
  }

  private async saveRegistry(): Promise<void> {
    await writeJsonAtomic(join(this.root, "registry.json"), this.registry);
  }

  /** Absolute directory for a session id, whether internal or registered. */
  sessionDir(id: string): string {
    return this.registry.external[id] ?? join(this.root, id);
  }

  location(id: string): string {
    return this.sessionDir(id);
  }

  normaliseRoot(path: string): string {
    return resolve(path);
  }

  /** Reverse lookup used by the watcher: which session owns this path? */
  sessionIdForPath(path: string): string | null {
    const p = resolve(path);
    for (const [id, dir] of Object.entries(this.registry.external)) {
      if (p.startsWith(resolve(dir))) return id;
    }
    if (p.startsWith(this.root)) {
      const rest = p.slice(this.root.length).replace(/^[\\/]/, "");
      const first = rest.split(/[\\/]/)[0];
      return first && first !== "registry.json" ? first : null;
    }
    return null;
  }

  watchRoots(): string[] {
    return [this.root, ...Object.values(this.registry.external)];
  }

  async listSessionIds(): Promise<string[]> {
    const ids = new Set<string>(Object.keys(this.registry.external));
    for (const entry of await readdir(this.root, { withFileTypes: true })) {
      if (entry.isDirectory() && existsSync(join(this.root, entry.name, "session.json"))) {
        ids.add(entry.name);
      }
    }
    return [...ids].sort();
  }

  async createSession(id: string, opts: { dir?: string }): Promise<void> {
    if (existsSync(join(this.sessionDir(id), "session.json")))
      throw new Conflict(`session ${id} exists`);
    if (opts.dir) {
      this.registry.external[id] = resolve(opts.dir);
      await this.saveRegistry();
    }
    const dir = this.sessionDir(id);
    await mkdir(join(dir, "pages"), { recursive: true });
    await mkdir(join(dir, "assets"), { recursive: true });
  }

  /** Register an existing directory that already contains session.json. */
  async registerExternal(dir: string): Promise<SessionManifest> {
    const abs = resolve(dir);
    const p = join(abs, "session.json");
    if (!existsSync(p)) throw new NotFound(`no session.json in ${abs}`);
    const parsed = SessionManifest.parse(JSON.parse(await readFile(p, "utf8")));
    this.registry.external[parsed.id] = abs;
    await this.saveRegistry();
    return parsed;
  }

  async deleteSession(id: string): Promise<void> {
    const dir = this.sessionDir(id);
    if (!existsSync(join(dir, "session.json"))) throw new NotFound(`session ${id}`);
    if (this.registry.external[id]) {
      // Never delete a directory we didn't create; just forget it.
      delete this.registry.external[id];
      await this.saveRegistry();
    } else {
      await rm(dir, { recursive: true, force: true });
    }
  }

  readManifest(id: string): Promise<unknown> {
    return readJson(join(this.sessionDir(id), "session.json"));
  }

  writeManifest(id: string, manifest: SessionManifest): Promise<void> {
    return writeJsonAtomic(join(this.sessionDir(id), "session.json"), manifest);
  }

  readFeedback(id: string): Promise<unknown> {
    return readJson(join(this.sessionDir(id), "feedback.json"));
  }

  writeFeedback(id: string, file: FeedbackFile): Promise<void> {
    return writeJsonAtomic(join(this.sessionDir(id), "feedback.json"), file);
  }

  async readBaseline(id: string): Promise<unknown> {
    try {
      return await readJson(join(this.sessionDir(id), "baseline.json"));
    } catch {
      return null;
    }
  }

  writeBaseline(id: string, file: BaselineFile): Promise<void> {
    return writeJsonAtomic(join(this.sessionDir(id), "baseline.json"), file);
  }

  pagePath(id: string, pageId: string): string {
    return join(this.sessionDir(id), "pages", `${pageId}.mdx`);
  }

  async listPages(id: string): Promise<string[]> {
    const dir = join(this.sessionDir(id), "pages");
    if (!existsSync(dir)) return [];
    return (await readdir(dir)).filter((f) => PAGE_EXT.test(f)).map((f) => f.replace(PAGE_EXT, ""));
  }

  async readPage(id: string, pageId: string): Promise<string | null> {
    const p = this.pagePath(id, pageId);
    const alt = p.replace(/\.mdx$/, ".md");
    const path = existsSync(p) ? p : existsSync(alt) ? alt : null;
    return path ? readFile(path, "utf8") : null;
  }

  async writePage(id: string, pageId: string, source: string): Promise<void> {
    await mkdir(join(this.sessionDir(id), "pages"), { recursive: true });
    await writeFile(this.pagePath(id, pageId), source, "utf8");
  }

  async deletePage(id: string, pageId: string): Promise<boolean> {
    const p = this.pagePath(id, pageId);
    if (!existsSync(p)) return false;
    await rm(p);
    return true;
  }

  /** Resolve an asset path inside the session dir, refusing traversal. */
  async assetPath(id: string, rel: string): Promise<string> {
    const dir = resolve(this.sessionDir(id));
    const abs = resolve(dir, rel);
    if (!abs.startsWith(dir)) throw new NotFound(`asset ${rel}`);
    try {
      const s = await stat(abs);
      if (!s.isFile()) throw new NotFound(`asset ${rel}`);
    } catch {
      throw new NotFound(`asset ${rel}`);
    }
    return abs;
  }
}
