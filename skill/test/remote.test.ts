// The pp CLI against a cloud instance ("remote"): a fake instance stands in
// for the Worker, checking the agent token and recording what the CLI
// uploads.

import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { existsSync, mkdtempSync, readFileSync, rmSync, unlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";

const PP = resolve(import.meta.dir, "../scripts/pp.ts");
const TOKEN = "pp_agent-token-1";

interface Call {
  method: string;
  path: string;
  query: URLSearchParams;
  body: string;
}

let home: string;
let server: ReturnType<typeof Bun.serve>;
let calls: Call[] = [];
const pages = new Map<string, string>();
const files = new Map<string, string>();
let status = "drafting";

function summary(id: string) {
  return {
    id,
    group: "team",
    title: "Remote plan",
    status,
    dir: `cloud:${id}`,
    updatedAt: new Date().toISOString(),
    allowedRoots: [],
    pageSummaries: [...pages.keys()].map((p) => ({ id: p, title: p, openFeedback: 0 })),
    openFeedback: 0,
    undeliveredBatches: 0,
  };
}

beforeAll(() => {
  home = mkdtempSync(join(tmpdir(), "pp-remote-"));
  server = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    async fetch(req) {
      const url = new URL(req.url);
      const body = await req.text();
      calls.push({ method: req.method, path: url.pathname, query: url.searchParams, body });
      if (url.pathname === "/api/health")
        return Response.json({ ok: true, version: "9.9.9", mode: "cloud" });
      if (req.headers.get("authorization") !== `Bearer ${TOKEN}`)
        return Response.json({ error: "Sign in first." }, { status: 401 });
      if (url.pathname === "/api/me")
        return Response.json({ kind: "agent", tokenId: "st-1", name: "laptop", groupId: "team" });
      if (url.pathname.endsWith("/guests") && req.method === "POST") {
        const { name } = JSON.parse(body) as { name: string };
        return Response.json(
          { id: "g-1", name, createdAt: "", lastSeenAt: null, url: `${url.origin}/#/guest/abc` },
          { status: 201 },
        );
      }
      if (url.pathname.endsWith("/feedback"))
        return url.searchParams.get("format") === "md"
          ? new Response("(no feedback)")
          : Response.json([]);
      const m = /^\/api\/sessions(?:\/([^/]+)(?:\/(pages|files)\/(.+))?)?$/.exec(url.pathname);
      if (!m) return Response.json({ error: "no route" }, { status: 404 });
      const [, id, kind, rest] = m;
      if (!id && req.method === "POST") return Response.json(summary("s-remote1"), { status: 201 });
      if (kind === "pages") {
        const pageId = decodeURIComponent(rest!);
        if (req.method === "PUT") {
          pages.set(pageId, JSON.parse(body).source);
          return Response.json({ id: pageId, error: null });
        }
        if (req.method === "DELETE") return Response.json({ ok: pages.delete(pageId) });
      }
      if (kind === "files") {
        const rel = rest!.split("/").map(decodeURIComponent).join("/");
        if (req.method === "PUT") files.set(rel, body);
        if (req.method === "DELETE") files.delete(rel);
        return Response.json({ ok: true });
      }
      if (id && req.method === "PATCH") status = JSON.parse(body).status ?? status;
      return Response.json(summary(id!));
    },
  });
});

afterAll(() => {
  server.stop(true);
  rmSync(home, { recursive: true, force: true });
});

async function pp(args: string[], stdin = ""): Promise<{ code: number; out: string; err: string }> {
  const proc = Bun.spawn(["bun", PP, ...args], {
    env: { ...process.env, PP_HOME: home, PP_URL: "http://127.0.0.1:1" },
    stdin: new TextEncoder().encode(stdin),
    stdout: "pipe",
    stderr: "pipe",
  });
  const [out, err, code] = await Promise.all([
    new Response(proc.stdout).text(),
    new Response(proc.stderr).text(),
    proc.exited,
  ]);
  return { code, out, err };
}

const base = () => `http://127.0.0.1:${server.port}`;

describe("pp against a remote", () => {
  let mirror: string;

  test("remote add checks the token before saving it, and keeps it out of config.json", async () => {
    const bad = await pp(["remote", "add", "work", base()], "wrong\n");
    expect(bad.code).not.toBe(0);
    expect(bad.err).toContain("refused the agent token");
    expect(existsSync(join(home, "config.json"))).toBe(false);

    const ok = await pp(["remote", "add", "work", base()], `${TOKEN}\n`);
    expect(ok.err).toBe("");
    expect(ok.out).toContain('agent token "laptop" for group team');
    expect(readFileSync(join(home, "config.json"), "utf8")).not.toContain(TOKEN);
    expect(readFileSync(join(home, "credentials.json"), "utf8")).toContain(TOKEN);

    const t = await pp(["remote", "test", "work"]);
    expect(t.out).toContain("version 9.9.9");
  });

  test("new --remote creates the session there and a local folder to write it in", async () => {
    const r = await pp(["new", "--remote", "work", "Remote plan", "--group", "team"]);
    expect(r.code).toBe(0);
    expect(JSON.parse(calls.findLast((c) => c.method === "POST")!.body)).toMatchObject({
      title: "Remote plan",
      group: "team",
    });
    mirror = join(home, "remote", "work", "s-remote1");
    expect(r.out).toContain(`dir: ${mirror}`);
    expect(r.out).toContain(`url: ${base()}/#/s/s-remote1`);
    expect(existsSync(join(mirror, "pages"))).toBe(true);
  });

  test("review uploads changed pages and assets first; push then has nothing to do", async () => {
    writeFileSync(join(mirror, "pages", "01-overview.mdx"), "# Overview\n");
    writeFileSync(join(mirror, "assets", "a.txt"), "hello");
    const r = await pp(["review", "s-remote1"]);
    expect(r.code).toBe(0);
    expect(pages.get("01-overview")).toBe("# Overview\n");
    expect(files.get("assets/a.txt")).toBe("hello");
    expect(status).toBe("awaiting-review");
    expect(r.out).toContain(`${base()}/#/s/s-remote1`);

    expect((await pp(["push", "s-remote1"])).out).toContain("nothing changed");
  });

  test("push sends only what changed, and deletes what was removed", async () => {
    calls = [];
    writeFileSync(join(mirror, "pages", "02-next.mdx"), "# Next\n");
    unlinkSync(join(mirror, "assets", "a.txt"));
    const r = await pp(["push", "s-remote1"]);
    expect(r.out).toContain("uploaded page(s): 02-next");
    expect(r.out).toContain("removed file(s): assets/a.txt");
    expect(calls.filter((c) => c.method === "PUT").map((c) => c.path)).toEqual([
      "/api/sessions/s-remote1/pages/02-next",
    ]);
    expect(files.has("assets/a.txt")).toBe(false);
  });

  test("page from stdin lands in the local folder and is pushed", async () => {
    const r = await pp(["page", "s-remote1", "03-stdin"], "# From stdin\n");
    expect(r.code).toBe(0);
    expect(readFileSync(join(mirror, "pages", "03-stdin.mdx"), "utf8")).toBe("# From stdin\n");
    expect(pages.get("03-stdin")).toBe("# From stdin\n");
  });

  test("feedback paths point into the local folder", async () => {
    calls = [];
    await pp(["feedback", "s-remote1"]);
    const q = calls.find((c) => c.path.endsWith("/feedback"))!.query;
    expect(q.get("format")).toBe("md");
    expect(q.get("dir")).toBe(mirror);
  });

  test("invite makes a guest link per named person", async () => {
    const r = await pp(["invite", "s-remote1", "Ann"]);
    expect(r.err).toBe("");
    expect(r.out).toContain(`g-1  Ann  ${base()}/#/guest/abc`);
    const post = calls.findLast((c) => c.path.endsWith("/guests"))!;
    expect(JSON.parse(post.body)).toEqual({ name: "Ann" });

    const unnamed = await pp(["invite", "s-remote1"]);
    expect(unnamed.code).not.toBe(0);
    expect(unnamed.err).toContain("name each guest");
  });
});
