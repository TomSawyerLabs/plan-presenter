// Cloud instances ("remotes") for the pp CLI: where they are, their agent
// tokens, which sessions live on which remote, and syncing a session's local
// mirror (pages/*.mdx and assets) up to it. Dependency-free, like _lib.ts.

import { chmodSync, existsSync, readdirSync, readFileSync, statSync } from "node:fs";
import { join, sep } from "node:path";
import { isatty } from "node:tty";
import {
  api,
  ApiError,
  loadConfig,
  ppHome,
  readJson,
  saveConfig,
  writeJsonAtomic,
  type RemoteConfig,
  type Target,
} from "./_lib.ts";

/** Secrets, kept out of config.json so that file can be shown or shared. */
interface Credentials {
  remotes: Record<string, { clientSecret: string }>;
}

/** A session that lives on a remote, and the local folder the agent writes it in. */
export interface RemoteSession {
  remote: string;
  dir: string;
}

export function credentialsPath(): string {
  return join(ppHome(), "credentials.json");
}

function remoteSessionsPath(): string {
  return join(ppHome(), "remote-sessions.json");
}

function loadCredentials(): Credentials {
  return readJson<Credentials>(credentialsPath()) ?? { remotes: {} };
}

function saveCredentials(c: Credentials): void {
  writeJsonAtomic(credentialsPath(), c);
  // Windows profiles are private to the user already; elsewhere, make it so.
  if (process.platform !== "win32") chmodSync(credentialsPath(), 0o600);
}

export const REMOTE_NAME = /^[a-z0-9][a-z0-9_-]{0,31}$/;

export function listRemotes(): [string, RemoteConfig][] {
  return Object.entries(loadConfig().remotes ?? {});
}

export function saveRemote(name: string, remote: RemoteConfig, clientSecret: string): void {
  const cfg = loadConfig();
  cfg.remotes = { ...cfg.remotes, [name]: remote };
  const creds = loadCredentials();
  creds.remotes[name] = { clientSecret };
  saveCredentials(creds);
  saveConfig(cfg);
}

export function removeRemote(name: string): boolean {
  const cfg = loadConfig();
  if (!cfg.remotes?.[name]) return false;
  delete cfg.remotes[name];
  saveConfig(cfg);
  const creds = loadCredentials();
  delete creds.remotes[name];
  saveCredentials(creds);
  return true;
}

export function targetFor(name: string, remote: RemoteConfig, clientSecret: string): Target {
  return {
    base: remote.url,
    remote: name,
    headers: { "CF-Access-Client-Id": remote.clientId, "CF-Access-Client-Secret": clientSecret },
  };
}

/** The API target for a configured remote; throws when it or its secret is missing. */
export function remoteTarget(name: string): Target {
  const remote = loadConfig().remotes?.[name];
  if (!remote) {
    const known = listRemotes().map(([n]) => n);
    throw new Error(
      `no remote named "${name}"${known.length ? ` (known: ${known.join(", ")})` : ""}; add it with: pp remote add`,
    );
  }
  const secret = loadCredentials().remotes[name]?.clientSecret;
  if (!secret)
    throw new Error(`remote "${name}" has no secret in ${credentialsPath()}; re-run pp remote add`);
  return targetFor(name, remote, secret);
}

/** Normalise and check a remote's base URL: https, except for a local dev Worker. */
export function remoteUrl(raw: string): string {
  let u: URL;
  try {
    u = new URL(raw);
  } catch {
    throw new Error(`not a URL: ${raw}`);
  }
  const local = u.hostname === "localhost" || u.hostname === "127.0.0.1";
  if (u.protocol !== "https:" && !(local && u.protocol === "http:"))
    throw new Error(`a remote must be https:// (got ${raw})`);
  return u.origin;
}

// ---------------------------------------------------------------------------
// Which sessions live where
// ---------------------------------------------------------------------------

function loadRemoteSessions(): Record<string, RemoteSession> {
  return readJson<Record<string, RemoteSession>>(remoteSessionsPath()) ?? {};
}

export function remoteSession(id: string): RemoteSession | null {
  return loadRemoteSessions()[id] ?? null;
}

export function setRemoteSession(id: string, s: RemoteSession): void {
  writeJsonAtomic(remoteSessionsPath(), { ...loadRemoteSessions(), [id]: s });
}

export function dropRemoteSession(id: string): void {
  const all = loadRemoteSessions();
  if (!(id in all)) return;
  delete all[id];
  writeJsonAtomic(remoteSessionsPath(), all);
}

export function defaultMirror(remote: string, id: string): string {
  return join(ppHome(), "remote", remote, id);
}

// ---------------------------------------------------------------------------
// Reading a secret without echoing it
// ---------------------------------------------------------------------------

const ENTER = new Set(["\r", "\n"]);
const CTRL_C = String.fromCharCode(3);
const BACKSPACE = new Set([String.fromCharCode(8), String.fromCharCode(127)]);

/** Read one line from the terminal without echo, or all of stdin when it is piped. */
export async function readSecret(promptText: string): Promise<string> {
  // Check with isatty: touching process.stdin first would swallow piped input.
  if (!isatty(0)) return (await Bun.stdin.text()).trim();
  const stdin = process.stdin;
  process.stderr.write(promptText);
  return new Promise((resolvePromise, reject) => {
    let buf = "";
    const finish = (err?: Error) => {
      stdin.off("data", onData);
      stdin.setRawMode(false);
      stdin.pause();
      process.stderr.write("\n");
      if (err) reject(err);
      else resolvePromise(buf.trim());
    };
    const onData = (chunk: string) => {
      for (const ch of chunk) {
        if (ENTER.has(ch)) return finish();
        if (ch === CTRL_C) return finish(new Error("cancelled"));
        if (BACKSPACE.has(ch)) buf = buf.slice(0, -1);
        else buf += ch;
      }
    };
    stdin.setRawMode(true);
    stdin.setEncoding("utf8");
    stdin.resume();
    stdin.on("data", onData);
  });
}

// ---------------------------------------------------------------------------
// Mirror sync
// ---------------------------------------------------------------------------

/** What was last uploaded from a mirror, by content hash. */
interface SyncState {
  pages: Record<string, string>;
  files: Record<string, string>;
}

const SYNC_FILE = ".pp-sync.json";
const PAGE_FILE = /^pages\/([^/]+)\.mdx?$/i;
/** Local-host files that are not content. */
const NOT_CONTENT = new Set(["session.json", "feedback.json", "baseline.json"]);

export interface PushResult {
  pages: string[];
  removedPages: string[];
  files: string[];
  removedFiles: string[];
  /** Pages that uploaded but did not compile: page id -> error. */
  compileErrors: Record<string, string>;
}

function hash(bytes: Uint8Array): string {
  return new Bun.CryptoHasher("sha256").update(bytes).digest("hex");
}

/** Every content file under the mirror, as forward-slash relative paths; dotfiles skipped. */
function walk(dir: string): string[] {
  const out: string[] = [];
  for (const entry of readdirSync(dir, { recursive: true }) as string[]) {
    const rel = entry.split(sep).join("/");
    if (rel.split("/").some((part) => part.startsWith("."))) continue;
    if (NOT_CONTENT.has(rel)) continue;
    if (statSync(join(dir, entry)).isFile()) out.push(rel);
  }
  return out.sort();
}

const enc = encodeURIComponent;

/**
 * Upload what changed in a session's mirror since the last push: pages by
 * their source, everything else as an asset. Files deleted locally are
 * deleted remotely. The sync state is saved after each upload, so an
 * interrupted push resumes where it stopped.
 */
export async function pushMirror(target: Target, id: string, dir: string): Promise<PushResult> {
  if (!existsSync(dir)) throw new Error(`the session's local folder is missing: ${dir}`);
  const statePath = join(dir, SYNC_FILE);
  const state = readJson<SyncState>(statePath) ?? { pages: {}, files: {} };
  const save = () => writeJsonAtomic(statePath, state);
  const result: PushResult = {
    pages: [],
    removedPages: [],
    files: [],
    removedFiles: [],
    compileErrors: {},
  };
  const base = `/api/sessions/${enc(id)}`;

  const seenPages = new Set<string>();
  const seenFiles = new Set<string>();
  for (const rel of walk(dir)) {
    const bytes = readFileSync(join(dir, rel));
    const h = hash(bytes);
    const page = PAGE_FILE.exec(rel)?.[1];
    if (page) {
      seenPages.add(page);
      if (state.pages[page] === h) continue;
      const res = await api<{ error: string | null }>(
        `${base}/pages/${enc(page)}`,
        { method: "PUT", body: JSON.stringify({ source: new TextDecoder().decode(bytes) }) },
        target,
      );
      if (res.error) result.compileErrors[page] = res.error;
      state.pages[page] = h;
      result.pages.push(page);
    } else {
      seenFiles.add(rel);
      if (state.files[rel] === h) continue;
      await api(
        `${base}/files/${rel.split("/").map(enc).join("/")}`,
        {
          method: "PUT",
          body: bytes,
          headers: { "content-type": Bun.file(join(dir, rel)).type || "application/octet-stream" },
        },
        target,
      );
      state.files[rel] = h;
      result.files.push(rel);
    }
    save();
  }

  for (const page of Object.keys(state.pages)) {
    if (seenPages.has(page)) continue;
    await deleteIgnoringMissing(`${base}/pages/${enc(page)}`, target);
    delete state.pages[page];
    result.removedPages.push(page);
    save();
  }
  for (const rel of Object.keys(state.files)) {
    if (seenFiles.has(rel)) continue;
    await deleteIgnoringMissing(`${base}/files/${rel.split("/").map(enc).join("/")}`, target);
    delete state.files[rel];
    result.removedFiles.push(rel);
    save();
  }
  return result;
}

/** Deleting what is already gone (removed in the UI, or by another push) is fine. */
async function deleteIgnoringMissing(path: string, target: Target): Promise<void> {
  try {
    await api(path, { method: "DELETE" }, target);
  } catch (err) {
    if (!(err instanceof ApiError && err.status === 404)) throw err;
  }
}

/** One line per kind of change, for the agent's log; empty when nothing changed. */
export function describePush(r: PushResult): string[] {
  const lines: string[] = [];
  const list = (xs: string[]) => xs.join(", ");
  if (r.pages.length) lines.push(`uploaded page(s): ${list(r.pages)}`);
  if (r.removedPages.length) lines.push(`removed page(s): ${list(r.removedPages)}`);
  if (r.files.length) lines.push(`uploaded file(s): ${list(r.files)}`);
  if (r.removedFiles.length) lines.push(`removed file(s): ${list(r.removedFiles)}`);
  for (const [page, err] of Object.entries(r.compileErrors))
    lines.push(`compile error in page ${page}: ${err}`);
  return lines;
}
