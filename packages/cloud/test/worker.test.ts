import { env } from "cloudflare:workers";
import { runDurableObjectAlarm } from "cloudflare:test";
import { beforeAll, beforeEach, describe, expect, it } from "vitest";
import type {
  CloudMe,
  CompiledPage,
  CreatedAgentToken,
  Feedback,
  Group,
  Member,
  Reviewer,
  SessionSummary,
} from "@plan-presenter/protocol";
import { admin, as, installAccess, sign, type Caller } from "./helpers.ts";

const anchor = { pageId: "plan", blockId: null, block: null, selection: null, targetId: null };
const PAGE = "# Plan\n\nUse SQLite for storage.\n";

beforeEach(installAccess);

describe("sign-in", () => {
  it("health needs no identity and says this is a cloud instance", async () => {
    const h = await as(null).json<{ mode: string }>("/api/health");
    expect(h.mode).toBe("cloud");
  });

  it("refuses requests without, or with a wrong, Access token", async () => {
    expect((await as(null).fetch("/api/me")).status).toBe(401);
    const wrongAud = await sign(
      { email: "admin@example.com" },
      { audience: "someone-else-aud-000000" },
    );
    const res = await as(null).fetch("/api/me", {
      headers: { "cf-access-jwt-assertion": wrongAud },
    });
    expect(res.status).toBe(401);
  });

  it("records people on first visit; admins come from ADMIN_EMAILS", async () => {
    const me = await admin.json<CloudMe>("/api/me");
    expect(me).toMatchObject({ kind: "user", email: "admin@example.com", isAdmin: true });
    const ana = await as({ email: "Ana@Example.com" }).json<CloudMe>("/api/me");
    expect(ana).toMatchObject({ email: "ana@example.com", isAdmin: false, name: null });
    await as({ email: "ana@example.com" }).json("/api/me", {
      method: "PATCH",
      json: { name: "Ana" },
    });
    expect((await as({ email: "ana@example.com" }).json<CloudMe>("/api/me")).kind).toBe("user");
  });

  it("refuses service tokens that are not registered agent tokens", async () => {
    const res = await as({ serviceToken: "stranger.access" }).fetch("/api/sessions");
    expect(res.status).toBe(403);
  });
});

describe("groups and roles", () => {
  const con = as({ email: "con@example.com" });
  const rev = as({ email: "rev@example.com" });
  const out = as({ email: "out@example.com" });

  beforeAll(async () => {
    await installAccess();
    await admin.json("/api/groups", { method: "POST", json: { id: "alpha", name: "Alpha" } }, 201);
    await admin.json("/api/groups/alpha/members/con%40example.com", {
      method: "PUT",
      json: { role: "contributor" },
    });
  });

  it("only admins create groups", async () => {
    const res = await con.fetch("/api/groups", { method: "POST", json: { id: "beta", name: "B" } });
    expect(res.status).toBe(403);
  });

  it("people see only their groups, with their role; admins see all", async () => {
    expect((await con.json<Group[]>("/api/groups")).map((g) => [g.id, g.role])).toEqual([
      ["alpha", "contributor"],
    ]);
    expect(await out.json<Group[]>("/api/groups")).toEqual([]);
    expect((await admin.json<Group[]>("/api/groups"))[0]!.role).toBe("admin");
    expect((await out.fetch("/api/groups/alpha/members")).status).toBe(404);
  });

  it("contributors add and remove reviewers, never contributors", async () => {
    await con.json("/api/groups/alpha/members/rev%40example.com", {
      method: "PUT",
      json: { role: "reviewer" },
    });
    const members = await rev.json<Member[]>("/api/groups/alpha/members");
    expect(members.map((m) => [m.email, m.role])).toEqual([
      ["con@example.com", "contributor"],
      ["rev@example.com", "reviewer"],
    ]);
    const promote = await con.fetch("/api/groups/alpha/members/rev%40example.com", {
      method: "PUT",
      json: { role: "contributor" },
    });
    expect(promote.status).toBe(403);
    const self = await con.fetch("/api/groups/alpha/members/con%40example.com", {
      method: "DELETE",
    });
    expect(self.status).toBe(403);
    const byReviewer = await rev.fetch("/api/groups/alpha/members/out%40example.com", {
      method: "PUT",
      json: { role: "reviewer" },
    });
    expect(byReviewer.status).toBe(403);
  });

  it("a group with sessions or tokens cannot be deleted", async () => {
    await admin.json("/api/groups", { method: "POST", json: { id: "empty", name: "Empty" } }, 201);
    await admin.json("/api/groups/empty", { method: "DELETE" });
    const t = await con.json<CreatedAgentToken>(
      "/api/groups/alpha/tokens",
      { method: "POST", json: { name: "laptop" } },
      201,
    );
    expect((await admin.fetch("/api/groups/alpha", { method: "DELETE" })).status).toBe(409);
    await con.json(`/api/groups/alpha/tokens/${t.id}`, { method: "DELETE" });
  });
});

describe("a session, end to end", () => {
  const con = as({ email: "con@example.com" });
  const rev = as({ email: "rev@example.com" });
  const out = as({ email: "out@example.com" });
  let agent: Caller;
  let token: CreatedAgentToken;

  beforeAll(async () => {
    await installAccess();
    await admin.json("/api/groups", { method: "POST", json: { id: "team", name: "Team" } }, 201);
    await admin.json("/api/groups", { method: "POST", json: { id: "other", name: "Other" } }, 201);
    await admin.json("/api/groups/team/members/con%40example.com", {
      method: "PUT",
      json: { role: "contributor" },
    });
    await admin.json("/api/groups/team/members/rev%40example.com", {
      method: "PUT",
      json: { role: "reviewer" },
    });
    token = await con.json<CreatedAgentToken>(
      "/api/groups/team/tokens",
      { method: "POST", json: { name: "ci" } },
      201,
    );
    expect(token.clientSecret).toMatch(/^secret-/);
    agent = as({ serviceToken: token.clientId });
  });

  it("reviewers cannot mint agent tokens", async () => {
    expect((await rev.fetch("/api/groups/team/tokens")).status).toBe(403);
  });

  it("an agent creates sessions only in its own group", async () => {
    const res = await agent.fetch("/api/sessions", {
      method: "POST",
      json: { title: "X", group: "other" },
    });
    expect(res.status).toBe(404);
    const s = await agent.json<SessionSummary>(
      "/api/sessions",
      { method: "POST", json: { id: "s1", title: "Storage plan" } },
      201,
    );
    expect(s).toMatchObject({ id: "s1", group: "team", status: "drafting" });
    expect(s.dir).toBe("https://plans.test/#/s/s1");
  });

  it("pages compile in the DO; reviewers read but may not write", async () => {
    const page = await agent.json<CompiledPage>("/api/sessions/s1/pages/plan", {
      method: "PUT",
      json: { source: PAGE },
    });
    expect(page.error).toBeNull();
    expect(page.blocks.length).toBeGreaterThan(0);
    const s = await rev.json<SessionSummary>("/api/sessions/s1");
    expect(s.pageSummaries.map((p) => p.title)).toEqual(["Plan"]);
    const write = await rev.fetch("/api/sessions/s1/pages/plan", {
      method: "PUT",
      json: { source: "x" },
    });
    expect(write.status).toBe(403);
    expect(
      (await rev.fetch("/api/sessions/s1", { method: "PATCH", json: { title: "mine" } })).status,
    ).toBe(403);
    expect((await out.fetch("/api/sessions/s1")).status).toBe(404);
  });

  it("feedback is stamped with the person; only they or a moderator may change it", async () => {
    const me = await rev.json<Reviewer>("/api/sessions/s1/reviewers/me");
    expect(me.token).toBeUndefined();
    const item = await rev.json<Feedback>(
      "/api/sessions/s1/feedback",
      {
        method: "POST",
        json: { kind: "change", anchor, body: "Postgres, please" },
      },
      201,
    );
    expect(item.reviewer?.id).toBe(me.id);
    expect(item.reviewer?.name).toBe("rev@example.com");
    // People cannot post as the agent.
    const fake = await rev.fetch("/api/sessions/s1/feedback", {
      method: "POST",
      json: { kind: "comment", anchor, body: "x", author: "agent" },
    });
    expect(fake.status).toBe(403);
    const other = await rev.json<Feedback>(
      "/api/sessions/s1/feedback",
      {
        method: "POST",
        json: { kind: "comment", anchor, body: "nit" },
      },
      201,
    );
    await con.json(`/api/sessions/s1/feedback/${other.id}`, {
      method: "PATCH",
      json: { status: "resolved" },
    });
    const conItem = await con.json<Feedback>(
      "/api/sessions/s1/feedback",
      {
        method: "POST",
        json: { kind: "comment", anchor, body: "agree" },
      },
      201,
    );
    expect(
      (await rev.fetch(`/api/sessions/s1/feedback/${conItem.id}`, { method: "DELETE" })).status,
    ).toBe(403);
  });

  it("send reaches the agent's wait, and the list is served from D1", async () => {
    const pending = agent.json<{
      timedOut: boolean;
      event: { type: string; batch?: number } | null;
    }>("/api/sessions/s1/wait?timeout=5000");
    await new Promise((r) => setTimeout(r, 50));
    const sent = await rev.json<{ batch: number; items: Feedback[] }>("/api/sessions/s1/send", {
      method: "POST",
    });
    // Everything the reviewer left goes in their batch, including the nit a
    // contributor already resolved; the contributor's own comment does not.
    expect(sent.items.map((f) => f.body)).toEqual(["Postgres, please", "nit"]);
    const woke = await pending;
    expect(woke.timedOut).toBe(false);
    expect(woke.event).toMatchObject({ type: "feedback.batch", batch: sent.batch });

    const md = await (
      await agent.fetch("/api/sessions/s1/feedback?format=md&status=open&dir=/work/s1")
    ).text();
    expect(md).toContain("/work/s1/pages/plan.mdx");
    expect(md).toContain("Postgres, please");

    await runDurableObjectAlarm(env.SESSIONS.get(env.SESSIONS.idFromName("s1")));
    const list = await rev.json<SessionSummary[]>("/api/sessions");
    expect(list.map((s) => [s.id, s.group, s.status])).toEqual([["s1", "team", "reviewed"]]);
    expect(await out.json<SessionSummary[]>("/api/sessions")).toEqual([]);
  });

  it("assets live in R2: authors upload, readers fetch, no traversal", async () => {
    const up = await agent.fetch("/api/sessions/s1/files/assets/chart.json", {
      method: "PUT",
      body: '{"x":[1,2]}',
      headers: { "content-type": "application/json" },
    });
    expect(up.status).toBe(201);
    const got = await rev.fetch("/api/sessions/s1/files/assets/chart.json");
    expect(got.headers.get("content-type")).toBe("application/json");
    expect(await got.json()).toEqual({ x: [1, 2] });
    expect(
      (await rev.fetch("/api/sessions/s1/files/assets/x", { method: "PUT", body: "x" })).status,
    ).toBe(403);
    expect((await rev.fetch("/api/sessions/s1/files/assets/%2E%2E/%2E%2E/s2/x")).status).toBe(404);
  });

  it("live events reach a socket for the session", async () => {
    const jwt = await sign({ email: "rev@example.com" });
    const { exports } = await import("cloudflare:workers");
    const res = await exports.default.fetch("https://plans.test/ws?session=s1", {
      headers: { upgrade: "websocket", "cf-access-jwt-assertion": jwt },
    });
    expect(res.status).toBe(101);
    const ws = res.webSocket!;
    const got: string[] = [];
    ws.accept();
    ws.addEventListener("message", (e) => {
      got.push(JSON.parse(String(e.data)).type);
    });
    await rev.json(
      "/api/sessions/s1/feedback",
      { method: "POST", json: { kind: "comment", anchor, body: "live" } },
      201,
    );
    await new Promise((r) => setTimeout(r, 50));
    expect(got).toContain("feedback.changed");
    ws.close();
  });

  it("deleting a session removes it everywhere", async () => {
    expect((await rev.fetch("/api/sessions/s1", { method: "DELETE" })).status).toBe(403);
    await con.json("/api/sessions/s1", { method: "DELETE" });
    expect((await rev.fetch("/api/sessions/s1")).status).toBe(404);
    expect(await env.FILES.list({ prefix: "sessions/s1/" })).toMatchObject({ objects: [] });
  });
});
