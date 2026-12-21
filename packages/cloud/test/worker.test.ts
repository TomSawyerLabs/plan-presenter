import { env } from "cloudflare:workers";
import { runDurableObjectAlarm } from "cloudflare:test";
import { beforeAll, describe, expect, it } from "vitest";
import type {
  AddedPerson,
  AuthStatus,
  Ceremony,
  CloudMe,
  CompiledPage,
  CreatedAgentToken,
  CreatedGuest,
  Feedback,
  Group,
  Guest,
  Member,
  Passkey,
  Reviewer,
  SessionSummary,
  SignInLink,
} from "@plan-presenter/protocol";
import {
  Caller,
  ORIGIN,
  Person,
  SETUP_TOKEN,
  SoftPasskey,
  agentFor,
  enroll,
  guestFor,
  invite,
  setUp,
  tokenOf,
} from "./helpers.ts";

const anchor = { pageId: "plan", blockId: null, block: null, selection: null, targetId: null };
const PAGE = "# Plan\n\nUse SQLite for storage.\n";

// One instance for the whole file: setup can happen only once.
let admin: Person;

beforeAll(async () => {
  expect(await new Caller().json<AuthStatus>("/api/auth/status")).toEqual({ setupNeeded: true });
  admin = await setUp();
});

describe("setup and signing in", () => {
  it("health and status need no sign-in; everything else does", async () => {
    const anon = new Caller();
    expect((await anon.json<{ mode: string }>("/api/health")).mode).toBe("cloud");
    expect(await anon.json<AuthStatus>("/api/auth/status")).toEqual({ setupNeeded: false });
    expect((await anon.fetch("/api/me")).status).toBe(401);
    expect((await anon.fetch("/api/sessions")).status).toBe(401);
  });

  it("setup made a signed-in admin, and is now closed", async () => {
    expect(await admin.json<CloudMe>("/api/me")).toMatchObject({
      kind: "user",
      name: "Ada Admin",
      isAdmin: true,
    });
    const again = await new Caller().fetch("/api/auth/setup/options", {
      method: "POST",
      json: { token: SETUP_TOKEN, name: "Mallory" },
    });
    expect(again.status).toBe(409);
  });

  it("a wrong setup token is refused", async () => {
    const res = await new Caller().fetch("/api/auth/setup/options", {
      method: "POST",
      json: { token: "not-the-setup-token-at-all", name: "Mallory" },
    });
    expect(res.status).toBe(403);
  });

  it("signs back in with the passkey; sign-out ends the session", async () => {
    await admin.post("/api/auth/sign-out");
    expect(admin.cookie).toBeNull();
    expect((await admin.fetch("/api/me")).status).toBe(401);
    await admin.signIn();
    expect((await admin.json<CloudMe>("/api/me")).kind).toBe("user");
  });

  it("an unknown passkey, or a replayed challenge, is refused", async () => {
    const stranger = new Person(await SoftPasskey.create(), "x");
    const c = await stranger.post<Ceremony>("/api/auth/sign-in/options");
    const res = await stranger.fetch("/api/auth/sign-in/verify", {
      method: "POST",
      json: { challengeId: c.challengeId, response: await stranger.passkey.assert(c.options) },
    });
    expect(res.status).toBe(401);

    const ok = await admin.post<Ceremony>("/api/auth/sign-in/options");
    const response = await admin.passkey.assert(ok.options);
    await admin.post("/api/auth/sign-in/verify", { challengeId: ok.challengeId, response });
    const replay = await admin.fetch("/api/auth/sign-in/verify", {
      method: "POST",
      json: { challengeId: ok.challengeId, response },
    });
    expect(replay.status).toBe(401);
  });

  it("a passkey made for another origin is refused", async () => {
    const p = new Person(await SoftPasskey.create(), "x");
    const c = await admin.post<Ceremony>("/api/auth/sign-in/options");
    const res = await p.fetch("/api/auth/sign-in/verify", {
      method: "POST",
      json: {
        challengeId: c.challengeId,
        response: await admin.passkey.assert(c.options, "https://evil.test"),
      },
    });
    expect(res.status).toBe(401);
  });

  it("cookie requests that change things must come from this origin", async () => {
    const res = await admin.fetch("/api/groups", {
      method: "POST",
      json: { id: "csrf", name: "CSRF" },
      headers: { origin: "https://evil.test" },
    });
    expect(res.status).toBe(403);
    const sneaky = await admin.fetch("/api/auth/sign-out", {
      method: "POST",
      headers: { origin: "https://evil.test" },
    });
    expect(sneaky.status).toBe(403);
  });

  it("the session cookie is host-only, HttpOnly, Secure, and SameSite=Lax", async () => {
    const p = new Person(admin.passkey, admin.name);
    const c = await p.post<Ceremony>("/api/auth/sign-in/options");
    const res = await p.fetch("/api/auth/sign-in/verify", {
      method: "POST",
      json: { challengeId: c.challengeId, response: await p.passkey.assert(c.options) },
    });
    const cookie = res.headers.get("set-cookie")!;
    expect(cookie).toMatch(/^__Host-pp-session=/);
    for (const attr of ["Path=/", "HttpOnly", "Secure", "SameSite=Lax"])
      expect(cookie).toContain(attr);
  });
});

describe("people, sign-in links, and passkeys", () => {
  let con: Person;
  let rev: Person;

  beforeAll(async () => {
    await admin.post("/api/groups", { id: "people", name: "People" }, 201);
    con = await invite(admin, "people", "Cora Contributor", "contributor");
    rev = await invite(con, "people", "Rex Reviewer", "reviewer");
  });

  it("an invite link enrolls the person once, and only once", async () => {
    const added = await admin.post<AddedPerson>(
      "/api/groups/people/members",
      { name: "Once", role: "reviewer" },
      201,
    );
    expect(added.link.url).toMatch(new RegExp(`^${ORIGIN}/#/enroll/`));
    expect(added.member).toMatchObject({ name: "Once", hasPasskey: false, lastSeenAt: null });
    const p = await enroll(added.link.url);
    expect(p.name).toBe("Once");
    const reuse = await new Caller().fetch("/api/auth/enroll/options", {
      method: "POST",
      json: { token: tokenOf(added.link.url) },
    });
    expect(reuse.status).toBe(404);
    const members = await admin.json<Member[]>("/api/groups/people/members");
    expect(members.find((m) => m.name === "Once")).toMatchObject({ hasPasskey: true });
  });

  it("members see their group's people; outsiders see nothing", async () => {
    const members = await rev.json<Member[]>("/api/groups/people/members");
    expect(members.map((m) => [m.name, m.role, m.addedBy])).toEqual(
      expect.arrayContaining([
        ["Cora Contributor", "contributor", "Ada Admin"],
        ["Rex Reviewer", "reviewer", "Cora Contributor"],
      ]),
    );
    await admin.post("/api/groups", { id: "private", name: "Private" }, 201);
    expect((await rev.fetch("/api/groups/private/members")).status).toBe(404);
    expect((await rev.json<Group[]>("/api/groups")).map((g) => g.id)).toEqual(["people"]);
  });

  it("contributors add reviewers but never contributors; reviewers add nobody", async () => {
    const promote = await con.fetch(`/api/groups/people/members/${rev.id}`, {
      method: "PUT",
      json: { role: "contributor" },
    });
    expect(promote.status).toBe(403);
    const newCon = await con.fetch("/api/groups/people/members", {
      method: "POST",
      json: { name: "Sneaky", role: "contributor" },
    });
    expect(newCon.status).toBe(403);
    const byRev = await rev.fetch("/api/groups/people/members", {
      method: "POST",
      json: { name: "Friend", role: "reviewer" },
    });
    expect(byRev.status).toBe(403);
    expect((await rev.fetch("/api/people")).status).toBe(403);
    expect((await con.json<{ name: string }[]>("/api/people")).map((p) => p.name)).toContain(
      "Rex Reviewer",
    );
  });

  it("a new sign-in link replaces lost passkeys; contributors can't make one for a contributor", async () => {
    const link = await con.post<SignInLink>(`/api/people/${rev.id}/sign-in-links`, {}, 201);
    const again = await enroll(link.url);
    expect(again.id).toBe(rev.id);
    expect((await again.json<CloudMe>("/api/me")).kind).toBe("user");
    expect(
      (await con.fetch(`/api/people/${admin.id}/sign-in-links`, { method: "POST" })).status,
    ).toBe(403);
    expect(
      (await rev.fetch(`/api/people/${con.id}/sign-in-links`, { method: "POST" })).status,
    ).toBe(403);
  });

  it("a signed-in person adds a second passkey, and can't remove the last one", async () => {
    const second = await SoftPasskey.create();
    const c = await con.post<Ceremony>("/api/me/passkeys/options");
    const keys = await con.post<Passkey[]>(
      "/api/me/passkeys",
      { challengeId: c.challengeId, response: await second.register(c.options), label: "Phone" },
      201,
    );
    expect(keys.map((k) => k.label)).toContain("Phone");
    const phone = new Person(second, con.name);
    await phone.signIn();
    expect((await phone.json<CloudMe>("/api/me")).kind).toBe("user");
    const first = keys.find((k) => k.label !== "Phone")!;
    await con.json(`/api/me/passkeys/${first.id}`, { method: "DELETE" });
    const last = keys.find((k) => k.label === "Phone")!;
    expect((await con.fetch(`/api/me/passkeys/${last.id}`, { method: "DELETE" })).status).toBe(409);
  });

  it("admins make admins, but never remove the last one", async () => {
    expect(
      (await con.fetch(`/api/people/${con.id}`, { method: "PATCH", json: { isAdmin: true } }))
        .status,
    ).toBe(403);
    const last = await admin.fetch(`/api/people/${admin.id}`, {
      method: "PATCH",
      json: { isAdmin: false },
    });
    expect(last.status).toBe(409);
  });

  it("only admins create groups", async () => {
    const res = await con.fetch("/api/groups", { method: "POST", json: { id: "b", name: "B" } });
    expect(res.status).toBe(403);
  });
});

describe("a session, end to end", () => {
  let con: Person;
  let rev: Person;
  let out: Person;
  let agent: Caller;

  beforeAll(async () => {
    await admin.post("/api/groups", { id: "team", name: "Team" }, 201);
    await admin.post("/api/groups", { id: "other", name: "Other" }, 201);
    con = await invite(admin, "team", "Con", "contributor");
    rev = await invite(con, "team", "Rev", "reviewer");
    out = await invite(admin, "other", "Out", "reviewer");
    agent = await agentFor(con, "team");
  });

  it("agent tokens: bearer only, shown once, reviewers can't mint them", async () => {
    expect((await rev.fetch("/api/groups/team/tokens")).status).toBe(403);
    const list = await con.json<CreatedAgentToken[]>("/api/groups/team/tokens");
    expect(list[0]).not.toHaveProperty("token");
    expect((await new Caller("pp_not-a-real-token").fetch("/api/sessions")).status).toBe(401);
    expect(agent.bearer).toMatch(/^pp_/);
  });

  it("an agent creates sessions only in its own group", async () => {
    const res = await agent.fetch("/api/sessions", {
      method: "POST",
      json: { title: "X", group: "other" },
    });
    expect(res.status).toBe(404);
    const s = await agent.post<SessionSummary>(
      "/api/sessions",
      { id: "s1", title: "Storage plan" },
      201,
    );
    expect(s).toMatchObject({ id: "s1", group: "team", status: "drafting" });
    expect(s.dir).toBe(`${ORIGIN}/#/s/s1`);
  });

  it("pages compile in the DO; reviewers read but may not write", async () => {
    const page = await agent.json<CompiledPage>("/api/sessions/s1/pages/plan", {
      method: "PUT",
      json: { source: PAGE },
    });
    expect(page.error).toBeNull();
    const s = await rev.json<SessionSummary>("/api/sessions/s1");
    expect(s.pageSummaries.map((p) => p.title)).toEqual(["Plan"]);
    const write = await rev.fetch("/api/sessions/s1/pages/plan", {
      method: "PUT",
      json: { source: "x" },
    });
    expect(write.status).toBe(403);
    expect((await out.fetch("/api/sessions/s1")).status).toBe(404);
  });

  it("feedback is stamped with the person; only they or a moderator may change it", async () => {
    const me = await rev.json<Reviewer>("/api/sessions/s1/reviewers/me");
    expect(me.token).toBeUndefined();
    const item = await rev.post<Feedback>(
      "/api/sessions/s1/feedback",
      { kind: "change", anchor, body: "Postgres, please" },
      201,
    );
    expect(item.reviewer).toMatchObject({ id: me.id, name: "Rev" });
    const fake = await rev.fetch("/api/sessions/s1/feedback", {
      method: "POST",
      json: { kind: "comment", anchor, body: "x", author: "agent" },
    });
    expect(fake.status).toBe(400); // only people leave feedback, so there is no agent author
    const other = await rev.post<Feedback>(
      "/api/sessions/s1/feedback",
      { kind: "comment", anchor, body: "nit" },
      201,
    );
    await con.json(`/api/sessions/s1/feedback/${other.id}`, {
      method: "PATCH",
      json: { status: "resolved" },
    });
    const conItem = await con.post<Feedback>(
      "/api/sessions/s1/feedback",
      { kind: "comment", anchor, body: "agree" },
      201,
    );
    expect(
      (await rev.fetch(`/api/sessions/s1/feedback/${conItem.id}`, { method: "DELETE" })).status,
    ).toBe(403);
  });

  it("each comment and edit reaches the agent's wait; the list is served from D1", async () => {
    type Woke = {
      timedOut: boolean;
      pending: boolean;
      event: { type: string; batch?: number; reviewer?: { name?: string } } | null;
    };
    const batchBodies = async (batch: number) =>
      (await agent.json<Feedback[]>(`/api/sessions/s1/feedback?batch=${batch}`)).map((f) => f.body);

    // Comments left while no agent waited are held, oldest first, one per comment.
    const held = await agent.json<Woke>("/api/sessions/s1/wait?timeout=5000");
    expect(held).toMatchObject({ timedOut: false, pending: true });
    expect(held.event).toMatchObject({ type: "feedback.batch", reviewer: { name: "Rev" } });
    expect(await batchBodies(held.event!.batch!)).toEqual(["Postgres, please"]);
    await agent.post("/api/sessions/s1/delivered", { through: 1_000 });

    const items = await agent.json<Feedback[]>("/api/sessions/s1/feedback");
    const mine = items.find((f) => f.body === "Postgres, please")!;
    const wake = async (act: () => Promise<unknown>) => {
      const waiting = agent.json<Woke>("/api/sessions/s1/wait?timeout=5000");
      await new Promise((r) => setTimeout(r, 50));
      await act();
      const woke = await waiting;
      expect(woke).toMatchObject({ timedOut: false, pending: false });
      expect(woke.event).toMatchObject({ type: "feedback.batch", reviewer: { name: "Rev" } });
      await agent.post("/api/sessions/s1/delivered", { through: woke.event!.batch });
      return woke.event!.batch!;
    };

    // Feedback only: nobody can reply to a comment, person or agent.
    for (const [who, author] of [
      [rev, "human"],
      [agent, "agent"],
    ] as const) {
      const res = await who.fetch(`/api/sessions/s1/feedback/${mine.id}/replies`, {
        method: "POST",
        json: { author, body: "or MySQL" },
      });
      expect(res.status).toBe(404);
    }

    // Rewording a comment sends it again with its new text.
    const edited = await wake(() =>
      rev.json(`/api/sessions/s1/feedback/${mine.id}`, {
        method: "PATCH",
        json: { body: "Postgres, definitely" },
      }),
    );
    expect(await batchBodies(edited)).toEqual(["Postgres, definitely"]);

    // Resolving is not a comment: nothing new for the agent.
    await con.json(`/api/sessions/s1/feedback/${mine.id}`, {
      method: "PATCH",
      json: { status: "resolved" },
    });
    expect((await agent.json<Woke>("/api/sessions/s1/wait?timeout=100")).timedOut).toBe(true);
    await con.json(`/api/sessions/s1/feedback/${mine.id}`, {
      method: "PATCH",
      json: { status: "open" },
    });

    await runDurableObjectAlarm(env.SESSIONS.get(env.SESSIONS.idFromName("s1")));
    const list = await rev.json<SessionSummary[]>("/api/sessions");
    // Reviewers commenting do not flip the shared session's status for everyone else.
    expect(list.map((s) => [s.id, s.group, s.status, s.openFeedback])).toEqual([
      ["s1", "team", "drafting", 2],
    ]);
    expect(await out.json<SessionSummary[]>("/api/sessions")).toEqual([]);
  });

  it("guest links: one session, comments under their name, revocable", async () => {
    expect(
      (await rev.fetch("/api/sessions/s1/guests", { method: "POST", json: { name: "G" } })).status,
    ).toBe(403);
    const made = await agent.post<CreatedGuest>(
      "/api/sessions/s1/guests",
      { name: "Gus Guest" },
      201,
    );
    expect(made.url).toMatch(new RegExp(`^${ORIGIN}/#/guest/`));
    const gus = new Caller();
    const opened = await gus.post<{ sessionId: string }>("/api/auth/guest", {
      token: tokenOf(made.url),
    });
    expect(opened.sessionId).toBe("s1");
    expect(await gus.json<CloudMe>("/api/me")).toMatchObject({ kind: "guest", name: "Gus Guest" });
    expect((await gus.json<SessionSummary[]>("/api/sessions")).map((s) => s.id)).toEqual(["s1"]);
    expect((await gus.fetch("/api/groups")).status).toBe(403);
    const item = await gus.post<Feedback>(
      "/api/sessions/s1/feedback",
      { kind: "question", anchor, body: "Why SQLite?" },
      201,
    );
    expect(item.reviewer?.name).toBe("Gus Guest");
    expect((await gus.fetch("/api/me", { method: "PATCH", json: { name: "Gus" } })).status).toBe(
      204,
    );
    expect((await gus.json<CloudMe>("/api/me")).name).toBe("Gus");
    expect(
      (await gus.fetch("/api/sessions/s1/pages/plan", { method: "PUT", json: { source: "x" } }))
        .status,
    ).toBe(403);
    expect((await gus.fetch("/api/sessions/s1/guests")).status).toBe(403);

    // A second session in the same group stays invisible to the guest.
    await agent.post("/api/sessions", { id: "s2", title: "Other plan" }, 201);
    expect((await gus.fetch("/api/sessions/s2")).status).toBe(404);

    const guests = await con.json<Guest[]>("/api/sessions/s1/guests");
    expect(guests.map((g) => [g.name, g.createdBy])).toEqual([["Gus", "agent ci"]]);
    await con.json(`/api/sessions/s1/guests/${made.id}`, { method: "DELETE" });
    expect((await gus.fetch("/api/sessions/s1")).status).toBe(401);
    expect(
      (
        await new Caller().fetch("/api/auth/guest", {
          method: "POST",
          json: { token: tokenOf(made.url) },
        })
      ).status,
    ).toBe(404);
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

  it("live events reach a same-origin socket; other origins are refused", async () => {
    const { exports } = await import("cloudflare:workers");
    const open = (origin: string) =>
      exports.default.fetch(`${ORIGIN}/ws?session=s1`, {
        headers: { upgrade: "websocket", cookie: `__Host-pp-session=${rev.cookie}`, origin },
      });
    expect((await open("https://evil.test")).status).toBe(403);
    const res = await open(ORIGIN);
    expect(res.status).toBe(101);
    const ws = res.webSocket!;
    const got: string[] = [];
    ws.accept();
    ws.addEventListener("message", (e) => {
      got.push(JSON.parse(String(e.data)).type);
    });
    await rev.post("/api/sessions/s1/feedback", { kind: "comment", anchor, body: "live" }, 201);
    await new Promise((r) => setTimeout(r, 50));
    expect(got).toContain("feedback.changed");
    ws.close();
  });

  it("a group with sessions or tokens cannot be deleted", async () => {
    expect((await admin.fetch("/api/groups/team", { method: "DELETE" })).status).toBe(409);
  });

  it("deleting a session removes it, its guests, and its files", async () => {
    const g = await guestFor(con, "s1", "Late Guest");
    expect((await rev.fetch("/api/sessions/s1", { method: "DELETE" })).status).toBe(403);
    await con.json("/api/sessions/s1", { method: "DELETE" });
    expect((await rev.fetch("/api/sessions/s1")).status).toBe(404);
    expect((await g.fetch("/api/me")).status).toBe(401);
    expect(await env.FILES.list({ prefix: "sessions/s1/" })).toMatchObject({ objects: [] });
  });
});
