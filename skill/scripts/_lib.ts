// Shared helpers for the pp CLI. Dependency-free so the installed skill
// works from ~/.claude/skills without a node_modules.

import {
  closeSync,
  existsSync,
  mkdirSync,
  openSync,
  readFileSync,
  renameSync,
  rmSync,
  statSync,
  writeFileSync,
  writeSync,
} from "node:fs";
import { homedir } from "node:os";
import { dirname, join, resolve, sep } from "node:path";

export const DEFAULT_PORT = 27411;

export interface PpConfig {
  /** Where the plan-presenter repo lives (dev installs run the host from it). */
  repoDir?: string;
  port?: number;
  /** Bind address for `pp serve` (127.0.0.1 or 0.0.0.0). */
  bind?: string;
  /** Sessions root passed to the host. */
  root?: string;
  /** Background self-update for release installs (default on). */
  autoUpdate?: boolean;
  /** Cloud instances by name (`pp remote add`); their secrets live in credentials.json. */
  remotes?: Record<string, RemoteConfig>;
}

export interface RemoteConfig {
  url: string;
  /** Cloudflare Access service token client id. */
  clientId: string;
}

export function ppHome(): string {
  return process.env.PP_HOME ?? join(homedir(), ".plan-presenter");
}

export function configPath(): string {
  return join(ppHome(), "config.json");
}

export function loadConfig(): PpConfig {
  return readJson<PpConfig>(configPath()) ?? {};
}

export function saveConfig(c: PpConfig): void {
  writeJsonAtomic(configPath(), c);
}

export function hostUrl(): string {
  if (process.env.PP_URL) return process.env.PP_URL.replace(/\/$/, "");
  const c = loadConfig();
  return `http://127.0.0.1:${c.port ?? DEFAULT_PORT}`;
}

/** URL a human on another machine would use (best-effort LAN address). */
export async function lanUrl(port: number): Promise<string | null> {
  const { networkInterfaces } = await import("node:os");
  for (const list of Object.values(networkInterfaces())) {
    for (const ni of list ?? []) {
      if (ni.family === "IPv4" && !ni.internal) return `http://${ni.address}:${port}`;
    }
  }
  return null;
}

export class ApiError extends Error {
  constructor(
    message: string,
    public status: number,
  ) {
    super(message);
  }
}

/** Where API calls go: the local host, or a cloud instance (`pp remote`). */
export interface Target {
  base: string;
  /** Extra headers on every request (a remote's Access service token). */
  headers?: Record<string, string>;
  /** The remote's name; absent for the local host. */
  remote?: string;
}

export function localTarget(): Target {
  return { base: hostUrl() };
}

export async function api<T>(
  path: string,
  init: RequestInit & { timeoutMs?: number } = {},
  target: Target = localTarget(),
): Promise<T> {
  const url = `${target.base}${path}`;
  const ctl = new AbortController();
  const timer = init.timeoutMs ? setTimeout(() => ctl.abort(), init.timeoutMs) : null;
  let res: Response;
  try {
    res = await fetch(url, {
      ...init,
      signal: ctl.signal,
      // A remote behind Cloudflare Access answers a bad token with a redirect to sign-in.
      redirect: target.remote ? "manual" : "follow",
      headers: {
        ...(typeof init.body === "string" ? { "content-type": "application/json" } : {}),
        ...target.headers,
        ...init.headers,
      },
    });
  } catch (e) {
    throw new ApiError(
      target.remote
        ? `cannot reach remote "${target.remote}" at ${target.base} (${(e as Error).message})`
        : `cannot reach plan-presenter host at ${target.base} (${(e as Error).message}). Run: pp serve`,
      0,
    );
  } finally {
    if (timer) clearTimeout(timer);
  }
  if (target.remote && (res.type === "opaqueredirect" || (res.status >= 300 && res.status < 400))) {
    throw new ApiError(
      `remote "${target.remote}" refused the agent token (Cloudflare Access sent a sign-in redirect). ` +
        `Check it with: pp remote test ${target.remote}`,
      401,
    );
  }
  const text = await res.text();
  if (!res.ok) {
    let msg = `${res.status} ${res.statusText}`;
    try {
      const j = JSON.parse(text) as { error?: string };
      if (j.error) msg = j.error;
    } catch {
      /* ignore */
    }
    throw new ApiError(msg, res.status);
  }
  const ct = res.headers.get("content-type") ?? "";
  return (ct.includes("json") ? JSON.parse(text) : text) as T;
}

export function skillDir(): string {
  return resolve(import.meta.dir, "..");
}

export function parseDuration(s: string | undefined, fallbackMs: number): number {
  if (!s) return fallbackMs;
  const m = /^(\d+(?:\.\d+)?)(ms|s|m|h)?$/.exec(s.trim());
  if (!m) throw new Error(`bad duration: ${s}`);
  const n = Number(m[1]);
  switch (m[2]) {
    case "ms":
      return n;
    case "m":
      return n * 60_000;
    case "h":
      return n * 3_600_000;
    default:
      return n * 1000;
  }
}

/** Minimal argv parser: flags (--x, --x=v, --x v, -x), positionals. */
export function parseArgv(argv: string[]): {
  _: string[];
  flags: Record<string, string | boolean>;
} {
  const _: string[] = [];
  const flags: Record<string, string | boolean> = {};
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i]!;
    if (a === "--") {
      _.push(...argv.slice(i + 1));
      break;
    }
    if (a.startsWith("--")) {
      const eq = a.indexOf("=");
      if (eq > 0) {
        flags[a.slice(2, eq)] = a.slice(eq + 1);
      } else {
        const key = a.slice(2);
        const next = argv[i + 1];
        if (next !== undefined && !next.startsWith("-")) {
          flags[key] = next;
          i++;
        } else flags[key] = true;
      }
    } else if (a.startsWith("-") && a.length > 1) {
      flags[a.slice(1)] = true;
    } else _.push(a);
  }
  return { _, flags };
}

export function str(v: string | boolean | undefined): string | undefined {
  return typeof v === "string" ? v : undefined;
}

// ---------------------------------------------------------------------------
// Paths, files, locks
// ---------------------------------------------------------------------------

function normPath(p: string): string {
  const r = resolve(p);
  return process.platform === "win32" ? r.toLowerCase() : r;
}

export function samePath(a: string, b: string): boolean {
  return normPath(a) === normPath(b);
}

export function isInsideDir(dir: string, p: string): boolean {
  const d = normPath(dir);
  return normPath(p).startsWith(d.endsWith(sep) ? d : d + sep);
}

/** Replace `dest` with `tmp`, retrying briefly: Windows refuses while another handle has it open. */
export function replaceFile(tmp: string, dest: string): void {
  for (let attempt = 0; ; attempt++) {
    try {
      renameSync(tmp, dest);
      return;
    } catch (err) {
      const code = (err as { code?: string }).code;
      if ((code === "EPERM" || code === "EBUSY" || code === "EACCES") && attempt < 10) {
        Bun.sleepSync(20 * (attempt + 1));
        continue;
      }
      rmSync(tmp, { force: true });
      throw err;
    }
  }
}

export function writeJsonAtomic(path: string, value: unknown): void {
  mkdirSync(dirname(path), { recursive: true });
  const tmp = `${path}.${process.pid}.tmp`;
  writeFileSync(tmp, `${JSON.stringify(value, null, 2)}\n`);
  replaceFile(tmp, path);
}

export function readJson<T>(path: string): T | null {
  try {
    return JSON.parse(readFileSync(path, "utf8")) as T;
  } catch {
    return null;
  }
}

export function pidAlive(pid: number): boolean {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    return (err as { code?: string }).code === "EPERM";
  }
}

export interface Lock {
  release(): void;
}

/**
 * Exclusive lock file (O_EXCL create) recording the owner's pid. A lock whose
 * owner has died, or that is older than `staleMs`, is taken over.
 */
export function acquireLock(path: string, staleMs: number): Lock | null {
  mkdirSync(dirname(path), { recursive: true });
  for (let attempt = 0; attempt < 2; attempt++) {
    try {
      const fd = openSync(path, "wx");
      writeSync(fd, JSON.stringify({ pid: process.pid, at: new Date().toISOString() }));
      closeSync(fd);
      return {
        release: () => {
          if (readJson<{ pid?: number }>(path)?.pid === process.pid) rmSync(path, { force: true });
        },
      };
    } catch (err) {
      if ((err as { code?: string }).code !== "EEXIST") throw err;
      let age: number;
      try {
        age = Date.now() - statSync(path).mtimeMs;
      } catch {
        continue; // vanished between our create and stat: try again
      }
      const owner = readJson<{ pid?: number }>(path);
      const stale =
        age > staleMs ||
        (owner?.pid !== undefined && !pidAlive(owner.pid)) ||
        (owner === null && age > 5_000); // half-written by a process that died
      if (!stale) return null;
      rmSync(path, { force: true });
    }
  }
  return null;
}

export function fileExists(path: string): boolean {
  return existsSync(path);
}
