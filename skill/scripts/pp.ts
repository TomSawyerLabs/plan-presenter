#!/usr/bin/env bun
/**
 * pp - agent CLI for plan-presenter (usage below; SKILL.md explains the loop).
 *
 * `pp serve` runs the host from the repo checkout recorded by the dev installer,
 * otherwise from the prebuilt binary under ~/.plan-presenter/bin (downloaded
 * from GitHub Releases on first use). Release installs update themselves in the
 * background; see _autoupdate.ts.
 */

import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import {
  autoUpdateStatus,
  maybeScheduleAutoUpdate,
  readState,
  runAutoUpdate,
  setAutoUpdate,
  takeUpdateNotice,
  updateLogPath,
} from "./_autoupdate.ts";
import { healthy, hostLogPath, installHost, serve, stop } from "./_host.ts";
import {
  api as apiAt,
  ApiError,
  DEFAULT_PORT,
  hostUrl,
  lanUrl,
  loadConfig,
  localTarget,
  parseArgv,
  parseDuration,
  samePath,
  str,
  type Target,
} from "./_lib.ts";
import {
  credentialsPath,
  defaultMirror,
  describePush,
  dropRemoteSession,
  listRemotes,
  pushMirror,
  readSecret,
  REMOTE_NAME,
  remoteSession,
  remoteTarget,
  remoteUrl,
  removeRemote,
  saveRemote,
  setRemoteSession,
  targetFor,
} from "./_remote.ts";
import {
  binaryVersion,
  currentHostBinary,
  fetchManifest,
  installHostBinary,
  installSkillBundle,
  isNewer,
  ManifestUnavailable,
  readCurrentHost,
  skillInfo,
  type CurrentHost,
} from "./_release.ts";

const USAGE = `pp - agent CLI for plan-presenter

  pp serve [--lan] [--port N]              start the host if it isn't running
  pp stop                                  stop the host started by pp serve
  pp status [<session>]                    host health, or a session summary + URL
  pp sessions                              list sessions
  pp new "<title>" [--id x] [--root DIR] [--dir DIR]   create a session
  pp page <session> <pageId> [--file F]    write a page (stdin if no --file)
  pp open <session> [--page P]             open the UI in the host machine's browser
  pp review <session> [--open] [--force]   ask for review (refuses while render errors are open)
  pp wait <session> [--timeout 9m] [--any] block until the human sends feedback; prints it
  pp errors <session> [--all]              render errors (compile/mermaid/chart/asset/...)
  pp feedback <session> [--open|--batch N|--since N|--json]
  pp reply <session> <id> "<text>"         sidebar reply (rarely read; answer in the page instead)
  pp resolve <session> <id>...             mark items resolved
  pp ack <session> <id>...                 mark items acknowledged
  pp close <session>                       close the session
  pp rm <session>                          delete (or unregister) a session
  pp invite <session> [name ...] [--count N]   mint private review links, one per person
                                           (on a remote: guest links; names required)
  pp reviewers <session> [--json]          list invited reviewers: name, done?, link
  pp version                               skill, host binary and running host versions
  pp update [--check] [--tag vX.Y.Z]       update now (release installs also update themselves)
  pp auto-update [on|off|status|now]       background self-update for release installs

cloud instances (sessions shared with a team; members sign in with passkeys):
  pp remote add <name> <url>               save an agent token (asks for it)
  pp remote [ls] | rm <name> | test <name>      list, forget, or check remotes
  pp new --remote <name> "<title>" [--group G] [--dir DIR]   create a session there; write
                                           its pages in the local folder it prints
  pp push <session>                        upload changed pages/assets (review, wait and
                                           errors push first, so this is rarely needed)
  pp sessions --remote <name> [--group G]  list a remote's sessions
  Other session commands find the session's remote themselves.`;

interface ReviewerRecord {
  id: string;
  token: string;
  name?: string;
  createdAt: string;
  lastSeenAt?: string;
  submittedAt?: string;
}

interface SessionSummary {
  id: string;
  /** Cloud instances only. */
  group?: string;
  title: string;
  status: string;
  dir: string;
  updatedAt: string;
  allowedRoots: string[];
  pageSummaries: { id: string; title: string; openFeedback: number }[];
  openFeedback: number;
  /** Absent from hosts older than 0.4.0. */
  undeliveredBatches?: number;
}

const { _: args, flags } = parseArgv(process.argv.slice(2));
const cmd = args[0];

function out(s: string): void {
  process.stdout.write(s.endsWith("\n") ? s : `${s}\n`);
}
function note(s: string): void {
  process.stderr.write(`pp: ${s}\n`);
}
function die(msg: string, code = 1): never {
  process.stderr.write(`pp: ${msg}\n`);
  process.exit(code);
}
/** Where this command's API calls go; a session on a remote switches it (useSession). */
let target: Target = localTarget();
/** The local folder of a remote session, which `pp push` uploads from. */
let mirror: string | null = null;

function api<T>(path: string, init?: RequestInit & { timeoutMs?: number }): Promise<T> {
  return apiAt<T>(path, init, target);
}

/**
 * Point the API at the session: its remote (from `pp new --remote`, or
 * `--remote`), else the local host, started if need be.
 */
async function useSession(id: string): Promise<void> {
  const known = remoteSession(id);
  const name = str(flags.remote) ?? known?.remote;
  if (!name) return ensureHost();
  target = remoteTarget(name);
  const dir = str(flags.dir);
  mirror = dir ? resolve(dir) : known?.remote === name ? known.dir : null;
}

/** Upload the remote session's local changes; a no-op for local sessions. */
async function push(id: string): Promise<boolean> {
  if (!target.remote || !mirror) return false;
  const r = await pushMirror(target, id, mirror);
  for (const line of describePush(r)) note(line);
  return Object.keys(r.compileErrors).length > 0;
}

/** Feedback as Markdown; file paths in it point into the local mirror for a remote session. */
function feedbackMd(id: string, query: string): Promise<string> {
  const q = new URLSearchParams(query);
  q.set("format", "md");
  if (mirror) q.set("dir", mirror);
  return api<string>(`/api/sessions/${encodeURIComponent(id)}/feedback?${q}`);
}

function need(i: number, what: string): string {
  const v = args[i];
  if (!v) die(`missing ${what}\n\n${USAGE}`);
  return v;
}
function numFlag(name: string): number | undefined {
  const v = str(flags[name]);
  return v === undefined ? undefined : Number(v);
}

/** Start the host if needed; progress goes to stderr so stdout stays parseable. */
async function ensureHost(): Promise<void> {
  const r = await serve({ log: note });
  if (r.started) note(`started host ${r.health.version} at ${r.url} (${r.source})`);
}

/** After a manual update: restart the pp-managed host into the new binary right away. */
async function restartInto(host: CurrentHost): Promise<void> {
  const h = await healthy();
  if (!h || (h.execPath && samePath(h.execPath, host.path))) return;
  const s = await stop(out);
  if (s === "stopped") {
    const r = await serve({ log: out });
    out(`host ${r.health.version} restarted from ${r.source}`);
  } else if (s === "not-ours") {
    out(
      "the running host isn't managed by pp serve (desktop app or manual start); restart it to use the new version",
    );
  } else if (s === "failed") {
    out(`could not stop the running host; see ${hostLogPath()}`);
  }
}

/**
 * Tell the host the agent has this batch, so a later `pp wait` does not
 * replay it. Done after printing: a crash before this point replays the batch,
 * which beats losing it. A host older than 0.4.0 has no such route; it also
 * never replays, so a 404 is simply ignored.
 */
async function markDelivered(id: string, through: number): Promise<void> {
  try {
    await api(`/api/sessions/${encodeURIComponent(id)}/delivered`, {
      method: "POST",
      body: JSON.stringify({ through }),
    });
  } catch (err) {
    if (!(err instanceof ApiError) || err.status !== 404) throw err;
  }
}

function sessionUrl(id: string, pageId?: string): string {
  return `${target.remote ? target.base : hostUrl()}/#/s/${encodeURIComponent(id)}${pageId ? `/${encodeURIComponent(pageId)}` : ""}`;
}

/** An invite link: the token rides in the query so the UI can attach it to every request. */
function reviewerUrl(base: string, id: string, token: string): string {
  return `${base}/?reviewer=${encodeURIComponent(token)}#/s/${encodeURIComponent(id)}`;
}

/** The base a person on another machine should use, when the host is bound to the LAN. */
async function shareBase(): Promise<string | null> {
  const cfg = loadConfig();
  if (cfg.bind !== "0.0.0.0") return null;
  return lanUrl(Number(cfg.port ?? DEFAULT_PORT));
}

function describeReviewer(id: string, r: ReviewerRecord, lan: string | null): string {
  const who = r.name ?? "(no name yet: they will be asked on first visit)";
  const state = r.submittedAt
    ? `done ${r.submittedAt}`
    : r.lastSeenAt
      ? `opened, last seen ${r.lastSeenAt}`
      : "not opened yet";
  const lines = [`${r.id}  ${who}  [${state}]`, `  local: ${reviewerUrl(hostUrl(), id, r.token)}`];
  if (lan) lines.push(`  share: ${reviewerUrl(lan, id, r.token)}`);
  return lines.join("\n");
}

function summarise(s: SessionSummary): string {
  const pages = s.pageSummaries
    .map((p) => `  - ${p.id}  "${p.title}"${p.openFeedback ? `  (${p.openFeedback} open)` : ""}`)
    .join("\n");
  const waiting = s.undeliveredBatches ?? 0;
  return [
    `session ${s.id}  "${s.title}"  status=${s.status}  open feedback=${s.openFeedback}`,
    ...(waiting
      ? [
          `${waiting} feedback batch${waiting === 1 ? "" : "es"} sent while no agent was waiting: run pp wait ${s.id}`,
        ]
      : []),
    ...(target.remote
      ? [
          `remote: ${target.remote}${s.group ? `  group: ${s.group}` : ""}`,
          `dir: ${mirror ?? "(no local folder on this machine; pass --dir to push from one)"}`,
        ]
      : [`dir: ${s.dir}`]),
    `url: ${sessionUrl(s.id)}`,
    target.remote
      ? "folder links: shown as copyable paths (a browser cannot open them on a reviewer's machine)"
      : s.allowedRoots.length
        ? `allowed roots: ${s.allowedRoots.join(", ")}`
        : "allowed roots: (none: Folder links disabled)",
    pages ? `pages:\n${pages}` : "pages: (none yet: write pages/*.mdx)",
  ].join("\n");
}

async function openInBrowser(url: string): Promise<void> {
  const argv =
    process.platform === "win32"
      ? ["cmd", "/c", "start", "", url]
      : process.platform === "darwin"
        ? ["open", url]
        : ["xdg-open", url];
  Bun.spawn(argv, { stdout: "ignore", stderr: "ignore" }).unref();
}

interface Health {
  version: string;
  mode?: string;
}

type CloudMe =
  | { kind: "agent"; name: string; groupId: string }
  | { kind: "user" | "guest"; name: string };

function describeMe(me: CloudMe): string {
  return me.kind === "agent"
    ? `agent token "${me.name}" for group ${me.groupId}`
    : `signed in as ${me.name}`;
}

interface Guest {
  id: string;
  name: string;
  createdAt: string;
  lastSeenAt: string | null;
}

/** Health and identity of a remote: the check `pp remote test` runs. */
async function describeRemote(name: string): Promise<string> {
  target = remoteTarget(name);
  const h = await api<Health>("/api/health");
  if (h.mode !== "cloud")
    die(`${target.base} is not a plan-presenter cloud instance (mode ${h.mode ?? "local"})`);
  const me = await api<CloudMe>("/api/me");
  return `remote "${name}" OK: ${target.base} (version ${h.version}), ${describeMe(me)}`;
}

/** Guest links on a remote: one per named person, for this session only. */
async function inviteGuests(id: string, names: string[]): Promise<void> {
  if (!names.length)
    die(
      `${id} is on remote "${target.remote}": name each guest (pp invite ${id} "Ana" "Bo"). ` +
        `Group members sign in themselves; share ${sessionUrl(id)} with them.`,
    );
  for (const name of names) {
    const g = await api<Guest & { url: string }>(`/api/sessions/${encodeURIComponent(id)}/guests`, {
      method: "POST",
      body: JSON.stringify({ name }),
    });
    out(`${g.id}  ${g.name}  ${g.url}`);
  }
  out("\n(each link is shown once; it opens only this session, until revoked on its Guests panel)");
}

/** Commands that must not trigger (or be interrupted by) background update checks. */
const NO_AUTO_UPDATE = new Set<string | undefined>([
  undefined,
  "help",
  "--help",
  "update",
  "auto-update",
  "__auto-update",
]);

async function main(): Promise<void> {
  if (!NO_AUTO_UPDATE.has(cmd)) {
    maybeScheduleAutoUpdate(import.meta.path);
    const notice = takeUpdateNotice();
    if (notice) note(notice);
  }

  switch (cmd) {
    case undefined:
    case "help":
    case "--help":
      out(USAGE);
      return;

    case "serve": {
      const r = await serve({
        port: numFlag("port"),
        bind: flags.lan ? "0.0.0.0" : str(flags.bind),
        repo: str(flags.repo),
        tag: str(flags.tag),
        log: out,
      });
      if (!r.started) {
        out(`host ${r.health.version} already running at ${r.url}`);
        if (flags.lan)
          out(
            "note: --lan ignored because the host is already running; pp stop, then pp serve --lan",
          );
        return;
      }
      out(
        `host ${r.health.version} started at ${r.url} from ${r.source} (pid ${r.pid}, log ${hostLogPath()})`,
      );
      if (loadConfig().bind === "0.0.0.0") {
        const lan = await lanUrl(Number(new URL(r.url).port));
        if (lan) out(`LAN: ${lan}`);
      }
      return;
    }

    case "stop": {
      const r = await stop(out);
      if (r === "not-running") out("host not running");
      else if (r === "not-ours")
        die(
          "the running host was not started by `pp serve` (desktop app or manual start); stop it there",
        );
      else if (r === "failed") die(`could not stop the host; see ${hostLogPath()}`);
      return;
    }

    case "version": {
      const info = skillInfo();
      const cfg = loadConfig();
      out(`skill: ${info.version} (${info.channel}) at ${info.dir}`);
      if (cfg.repoDir) out(`repo: ${cfg.repoDir}`);
      const bin = currentHostBinary();
      const binVersion = bin
        ? (readCurrentHost()?.version ?? (await binaryVersion(bin)) ?? "?")
        : null;
      out(`host binary: ${bin ? `${binVersion} at ${bin}` : "(not installed)"}`);
      const h = await healthy();
      out(
        `running host: ${h ? `${h.version} at ${hostUrl()}${h.execPath ? ` (${h.execPath})` : ""}` : "none"}`,
      );
      const st = readState();
      const check = st.lastCheckAt
        ? `; last check ${st.lastCheckAt}${st.lastCheckOk === false ? ` (failed: ${st.lastError})` : ""}`
        : "";
      out(
        `auto-update: ${autoUpdateStatus(info).reason}${check}${st.latestVersion ? `; latest release ${st.latestVersion}` : ""}`,
      );
      return;
    }

    case "update": {
      const info = skillInfo();
      if (info.channel !== "release") {
        out(
          `dev install (skill ${info.version}); it follows ${loadConfig().repoDir ?? "its checkout"}: ` +
            "git pull && bun install && bun run build",
        );
        return;
      }
      const tag = str(flags.tag);
      let manifest;
      try {
        manifest = await fetchManifest(tag);
      } catch (err) {
        if (!(err instanceof ManifestUnavailable && err.status === 404 && tag)) throw err;
        if (flags.check) return out(`release ${tag} predates update manifests`);
        out(`release ${tag} predates update manifests; installing its host binary only`);
        await restartInto(await installHost(tag, out));
        return;
      }
      out(
        `installed: ${info.version}; ${tag ? "requested" : "latest release"}: ${manifest.version}`,
      );
      if (flags.check) return;
      if (!tag && !isNewer(manifest.version, info.version)) return out("already up to date");
      const host = await installHostBinary(manifest, out);
      const res = await installSkillBundle(manifest, info.dir, out);
      out(
        `skill ${manifest.version} installed (${res.written} files` +
          `${res.removed.length ? `, removed ${res.removed.join(", ")}` : ""})`,
      );
      await restartInto(host);
      return;
    }

    case "auto-update": {
      const sub = args[1] ?? "status";
      if (sub === "on" || sub === "off") {
        setAutoUpdate(sub === "on");
      } else if (sub === "now") {
        const r = await runAutoUpdate({ waitForIdle: false, log: out, force: true });
        out(
          `result: ${r.status}${r.to ? ` ${r.from} -> ${r.to}` : ""}` +
            `${r.restart ? `; host restart: ${r.restart}` : ""}${r.error ? `; ${r.error}` : ""}`,
        );
        return;
      } else if (sub !== "status") {
        die("usage: pp auto-update [on|off|status|now]");
      }
      const st = readState();
      out(`auto-update: ${autoUpdateStatus().reason}`);
      if (st.lastCheckAt) {
        out(
          `last check: ${st.lastCheckAt}${st.lastCheckOk === false ? ` (failed: ${st.lastError})` : ""}`,
        );
      }
      if (st.latestVersion) out(`latest release seen: ${st.latestVersion}`);
      if (st.installed) {
        const i = st.installed;
        out(`last update: ${i.from} -> ${i.version} at ${i.at} (host restart: ${i.hostRestart})`);
      }
      out(`log: ${updateLogPath()}`);
      return;
    }

    case "__auto-update": {
      // Detached background job spawned by maybeScheduleAutoUpdate; output goes to update.log.
      const log = (s: string) =>
        process.stdout.write(`${new Date().toISOString()} [${process.pid}] ${s}\n`);
      try {
        await runAutoUpdate({ waitForIdle: true, log });
      } catch (err) {
        log(`error: ${(err as Error).stack ?? String(err)}`);
      }
      return;
    }

    case "status": {
      if (args[1]) {
        await useSession(args[1]);
        await push(args[1]);
        const s = await api<SessionSummary>(`/api/sessions/${encodeURIComponent(args[1])}`);
        out(summarise(s));
      } else if (str(flags.remote)) {
        out(await describeRemote(str(flags.remote)!));
      } else {
        const h = await healthy();
        out(
          h
            ? `host ${h.version} OK at ${hostUrl()}`
            : `host NOT running (expected ${hostUrl()}). Run: pp serve`,
        );
        if (!h) process.exit(2);
      }
      return;
    }

    case "sessions": {
      const remote = str(flags.remote);
      if (remote) target = remoteTarget(remote);
      else await ensureHost();
      const q = remote && str(flags.group) ? `?group=${encodeURIComponent(str(flags.group)!)}` : "";
      const list = await api<SessionSummary[]>(`/api/sessions${q}`);
      if (flags.json) return out(JSON.stringify(list, null, 2));
      if (!list.length) return out("(no sessions)");
      for (const s of list) {
        out(
          `${s.id}  ${s.status.padEnd(15)}  open=${String(s.openFeedback).padEnd(3)}  ` +
            `${s.group ? `[${s.group}]  ` : ""}${s.title}`,
        );
      }
      return;
    }

    case "new": {
      const title = need(1, "title");
      const remote = str(flags.remote);
      if (remote) {
        target = remoteTarget(remote);
        const s = await api<SessionSummary>("/api/sessions", {
          method: "POST",
          body: JSON.stringify({
            title,
            id: str(flags.id),
            group: str(flags.group),
            meta: { cwd: process.cwd() },
          }),
        });
        mirror = resolve(str(flags.dir) ?? defaultMirror(remote, s.id));
        mkdirSync(join(mirror, "pages"), { recursive: true });
        mkdirSync(join(mirror, "assets"), { recursive: true });
        setRemoteSession(s.id, { remote, dir: mirror });
        out(summarise(s));
        out(
          `\nNext: write ${join(mirror, "pages", "01-overview.mdx")} then run: pp review ${s.id} --open` +
            "\n(review, wait and errors upload the folder's changes first)",
        );
        return;
      }
      await ensureHost();
      const roots = ([] as string[])
        .concat(flags.root ? [String(flags.root)] : [])
        .map((r) => resolve(r));
      // Default: allow the current working directory so folder links to the project work.
      if (!roots.length && !flags["no-root"]) roots.push(process.cwd());
      const body = { title, id: str(flags.id), allowedRoots: roots, meta: { cwd: process.cwd() } };
      const dir = str(flags.dir);
      let s: SessionSummary;
      if (dir) {
        // External dir: create the manifest locally, then register.
        const abs = resolve(dir);
        mkdirSync(join(abs, "pages"), { recursive: true });
        mkdirSync(join(abs, "assets"), { recursive: true });
        const id = body.id ?? `s-${Date.now().toString(36)}`;
        const now = new Date().toISOString();
        writeFileSync(
          join(abs, "session.json"),
          JSON.stringify(
            {
              id,
              title,
              status: "drafting",
              createdAt: now,
              updatedAt: now,
              allowedRoots: roots,
              pages: [],
              meta: body.meta,
            },
            null,
            2,
          ) + "\n",
        );
        s = await api<SessionSummary>("/api/sessions/register", {
          method: "POST",
          body: JSON.stringify({ dir: abs }),
        });
      } else {
        s = await api<SessionSummary>("/api/sessions", {
          method: "POST",
          body: JSON.stringify(body),
        });
      }
      out(summarise(s));
      out(
        `\nNext: write ${join(s.dir, "pages", "01-overview.mdx")} then run: pp review ${s.id} --open`,
      );
      return;
    }

    case "page": {
      const id = need(1, "session");
      const pageId = need(2, "pageId");
      await useSession(id);
      const file = str(flags.file);
      const source = file ? readFileSync(file, "utf8") : await Bun.stdin.text();
      if (mirror) {
        // Keep the mirror the source of truth: write the page there and push it.
        writeFileSync(join(mirror, "pages", `${pageId}.mdx`), source);
        if (await push(id)) process.exit(4);
        out(`wrote page ${pageId}: ${sessionUrl(id, pageId)}`);
        return;
      }
      const page = await api<{ error: string | null }>(
        `/api/sessions/${encodeURIComponent(id)}/pages/${encodeURIComponent(pageId)}`,
        { method: "PUT", body: JSON.stringify({ source }) },
      );
      if (page.error) {
        out(`compile error in ${pageId}: ${page.error}`);
        process.exit(4);
      }
      out(`wrote page ${pageId}: ${sessionUrl(id, pageId)}`);
      return;
    }

    case "open": {
      const id = need(1, "session");
      await useSession(id);
      const url = sessionUrl(id, str(flags.page));
      await openInBrowser(url);
      out(url);
      return;
    }

    case "review": {
      const id = need(1, "session");
      await useSession(id);
      await push(id);
      await api(`/api/sessions/${encodeURIComponent(id)}`); // compiles pages; see "errors"
      const errors = await api<unknown[]>(
        `/api/sessions/${encodeURIComponent(id)}/feedback?kind=error&status=open`,
      );
      if (errors.length && !flags.force) {
        out(await feedbackMd(id, "kind=error&status=open"));
        die(
          `${errors.length} render error(s) are open; fix them before asking for review (or pass --force)`,
          4,
        );
      }
      const s = await api<SessionSummary>(`/api/sessions/${encodeURIComponent(id)}`, {
        method: "PATCH",
        body: JSON.stringify({ status: "awaiting-review" }),
      });
      if (flags.open) await openInBrowser(sessionUrl(id));
      out(`session ${id} is awaiting review: ${sessionUrl(id)}`);
      const lan = target.remote ? null : await lanUrl(Number(loadConfig().port ?? DEFAULT_PORT));
      if (lan && loadConfig().bind === "0.0.0.0") out(`LAN: ${lan}/#/s/${encodeURIComponent(id)}`);
      if (!s.pageSummaries.length) out("warning: session has no pages yet");
      return;
    }

    case "wait": {
      const id = need(1, "session");
      await useSession(id);
      const total = parseDuration(str(flags.timeout), 9 * 60_000);
      const any = !!flags.any;
      const deadline = Date.now() + total;
      await push(id);
      const before = await api<SessionSummary>(`/api/sessions/${encodeURIComponent(id)}`);
      // Render errors already waiting? Return them right away.
      const openErrors = await api<unknown[]>(
        `/api/sessions/${encodeURIComponent(id)}/feedback?kind=error&status=open`,
      );
      if (openErrors.length) {
        out(await feedbackMd(id, "kind=error&status=open"));
        return;
      }
      process.stderr.write(
        `waiting for feedback on "${before.title}" (${sessionUrl(id)}) up to ${Math.round(total / 1000)}s…\n`,
      );
      let failures = 0;
      while (Date.now() < deadline) {
        const slice = Math.min(25_000, deadline - Date.now());
        let r: {
          timedOut: boolean;
          /** The batch was sent while no agent was waiting; the host held it. */
          pending?: boolean;
          event: { type: string; batch?: number; reviewer?: { id: string; name?: string } } | null;
        };
        try {
          r = await api(
            `/api/sessions/${encodeURIComponent(id)}/wait?timeout=${slice}${any ? "&any=1" : ""}`,
            { timeoutMs: slice + 5_000 },
          );
          failures = 0;
        } catch (err) {
          // The host went away (crash, or an update restarting it), or the
          // network dropped: reconnect and keep waiting.
          if (!(err instanceof ApiError) || err.status !== 0 || ++failures > 5) throw err;
          note(
            `lost ${target.remote ? `remote "${target.remote}"` : "the host"}; reconnecting (${failures}/5)`,
          );
          await Bun.sleep(1000 * failures);
          if (!target.remote) {
            try {
              await ensureHost();
            } catch {
              /* retried on the next pass */
            }
          }
          continue;
        }
        if (!r.timedOut && r.event) {
          const who = r.event.reviewer ? (r.event.reviewer.name ?? r.event.reviewer.id) : null;
          if (r.event.type === "reviewer.submitted") {
            out(`Reviewer ${who} marked their review done; nothing new to read from them.`);
            return;
          }
          if (who) note(`batch #${r.event.batch} from reviewer ${who}`);
          if (r.pending && r.event.batch)
            note(
              `batch #${r.event.batch} was sent while no agent was waiting; the host held it for you`,
            );
          const q =
            r.event.type === "render.error"
              ? "kind=error&status=open"
              : r.event.type === "feedback.batch" && r.event.batch
                ? `batch=${r.event.batch}`
                : "";
          out(await feedbackMd(id, q));
          if (r.event.type === "feedback.batch" && r.event.batch)
            await markDelivered(id, r.event.batch);
          return;
        }
      }
      process.stderr.write(
        "timed out; re-run `pp wait` to keep waiting, or `pp feedback` to see what's there.\n",
      );
      process.exit(3);
    }

    case "errors": {
      const id = need(1, "session");
      await useSession(id);
      await push(id);
      // Fetching the summary compiles every page, so errors are current even if
      // the file watcher missed a write.
      await api(`/api/sessions/${encodeURIComponent(id)}`);
      out(await feedbackMd(id, flags.all ? "kind=error" : "kind=error&status=open"));
      return;
    }

    case "feedback": {
      const id = need(1, "session");
      await useSession(id);
      const q = new URLSearchParams();
      if (flags.open) q.set("status", "open");
      if (str(flags.batch)) q.set("batch", String(flags.batch));
      if (str(flags.since)) q.set("since", String(flags.since));
      if (!flags.json) return out(await feedbackMd(id, q.toString()));
      const res = await api<unknown>(`/api/sessions/${encodeURIComponent(id)}/feedback?${q}`);
      out(JSON.stringify(res, null, 2));
      return;
    }

    case "reply": {
      const id = need(1, "session");
      await useSession(id);
      const fid = need(2, "feedback id");
      const body = need(3, "text");
      await api(
        `/api/sessions/${encodeURIComponent(id)}/feedback/${encodeURIComponent(fid)}/replies`,
        { method: "POST", body: JSON.stringify({ author: "agent", body }) },
      );
      out(`replied to ${fid}`);
      note("the human reads the pages, not replies; anything they need belongs in the page.");
      return;
    }

    case "resolve":
    case "ack": {
      const id = need(1, "session");
      await useSession(id);
      const ids = args.slice(2);
      if (!ids.length) die("missing feedback id(s)");
      const status = cmd === "resolve" ? "resolved" : "acknowledged";
      for (const fid of ids) {
        await api(`/api/sessions/${encodeURIComponent(id)}/feedback/${encodeURIComponent(fid)}`, {
          method: "PATCH",
          body: JSON.stringify({ status }),
        });
        out(`${fid} -> ${status}`);
      }
      return;
    }

    case "close": {
      const id = need(1, "session");
      await useSession(id);
      await api(`/api/sessions/${encodeURIComponent(id)}`, {
        method: "PATCH",
        body: JSON.stringify({ status: "closed" }),
      });
      out(`closed ${id}`);
      return;
    }

    case "rm": {
      const id = need(1, "session");
      await useSession(id);
      await api(`/api/sessions/${encodeURIComponent(id)}`, { method: "DELETE" });
      out(`removed ${id}`);
      if (target.remote) {
        dropRemoteSession(id);
        if (mirror) out(`its local folder is kept: ${mirror}`);
      }
      return;
    }

    case "invite": {
      const id = need(1, "session");
      await useSession(id);
      const names = args.slice(2);
      if (target.remote) return inviteGuests(id, names);
      const count = names.length || Math.max(1, Number(str(flags.count) ?? 1));
      const lan = await shareBase();
      for (let i = 0; i < count; i++) {
        const name = names[i];
        const r = await api<ReviewerRecord>(`/api/sessions/${encodeURIComponent(id)}/reviewers`, {
          method: "POST",
          body: JSON.stringify(name ? { name } : {}),
        });
        out(describeReviewer(id, r, lan));
      }
      if (!lan)
        out(
          "\n(host is bound to localhost; restart with `pp serve --lan` to get a link others can open)",
        );
      return;
    }

    case "reviewers": {
      const id = need(1, "session");
      await useSession(id);
      const list = await api<ReviewerRecord[]>(`/api/sessions/${encodeURIComponent(id)}/reviewers`);
      if (target.remote) {
        // People who have opened the session, and the guest links (never shown again).
        const guests = await api<Guest[]>(`/api/sessions/${encodeURIComponent(id)}/guests`);
        if (flags.json) return out(JSON.stringify({ reviewers: list, guests }, null, 2));
        if (!list.length) out("(nobody has opened it yet)");
        for (const r of list) {
          const seen = r.submittedAt
            ? `done ${r.submittedAt}`
            : `last seen ${r.lastSeenAt ?? r.createdAt}`;
          out(`${r.id}  ${r.name ?? "(no name)"}  [${seen}]`);
        }
        if (guests.length) out("\nguest links:");
        for (const g of guests)
          out(
            `${g.id}  ${g.name}  [${g.lastSeenAt ? `last seen ${g.lastSeenAt}` : "not opened yet"}]`,
          );
        return;
      }
      if (flags.json) return out(JSON.stringify(list, null, 2));
      if (!list.length) return out("(no reviewers invited; see: pp invite)");
      const lan = await shareBase();
      for (const r of list) out(describeReviewer(id, r, lan));
      return;
    }

    case "push": {
      const id = need(1, "session");
      await useSession(id);
      if (!target.remote) die(`${id} is a local session: the host reads its folder directly`);
      if (!mirror) die(`no local folder for ${id} on this machine; pass --dir DIR`);
      const r = await pushMirror(target, id, mirror);
      const lines = describePush(r);
      out(lines.length ? lines.join("\n") : "nothing changed since the last push");
      if (Object.keys(r.compileErrors).length) process.exit(4);
      return;
    }

    case "remote":
    case "remotes": {
      const sub = args[1] ?? "ls";
      if (sub === "ls" || sub === "list") {
        const all = listRemotes();
        if (!all.length) return out("(no remotes; add one with: pp remote add <name> <url>)");
        for (const [name, r] of all) out(`${name}  ${r.url}`);
        return;
      }
      if (sub === "add") {
        const name = need(2, "remote name");
        if (!REMOTE_NAME.test(name))
          die(`a remote name is lowercase letters, digits, - and _ (got "${name}")`);
        const url = remoteUrl(need(3, "instance URL"));
        const token = await readSecret("agent token (from the group's page on the instance): ");
        if (!token) die("no token given");
        // Check the token before saving it, so a typo never lands in the config.
        target = targetFor(name, { url }, token);
        const me = await api<CloudMe>("/api/me");
        saveRemote(name, { url }, token);
        out(`saved remote "${name}": ${describeMe(me)}`);
        out(`token stored in ${credentialsPath()}`);
        return;
      }
      if (sub === "rm" || sub === "remove") {
        const name = need(2, "remote name");
        if (!removeRemote(name)) die(`no remote named "${name}"`);
        out(
          `removed remote "${name}" and its token (which still works until it is revoked on the instance)`,
        );
        return;
      }
      if (sub === "test") return out(await describeRemote(need(2, "remote name")));
      die("usage: pp remote [ls] | add <name> <url> | rm <name> | test <name>");
    }

    default:
      die(`unknown command "${cmd}"\n\n${USAGE}`);
  }
}

// Awaited at top level: otherwise Bun exits while a stdin read is pending
// (`pp page` without --file, `pp remote add` with a piped secret).
await main().catch((e) => {
  if (e instanceof ApiError) die(e.message, e.status === 0 ? 2 : 1);
  die(e instanceof Error ? e.message : String(e));
});
