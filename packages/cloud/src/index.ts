/**
 * plan-presenter cloud Worker.
 *
 * It signs people in itself (`auth.ts`: passkeys for members, private links
 * for guests; agents send a bearer token), looks up the caller's role in the
 * session's group (D1), and forwards per-session requests to the session's
 * Durable Object. People, groups, memberships, sign-in links, guest links,
 * agent tokens, the session list, and session assets (R2) are served here.
 * The UI is static assets.
 */

import { Hono, type Context } from "hono";
import { Conflict, Forbidden, NotFound, errorHandler } from "@plan-presenter/host/core";
import type { Action } from "@plan-presenter/host/core";
import { z } from "zod";
import {
  AddPerson,
  CeremonyResponse,
  CreateAgentToken,
  CreateCloudSession,
  CreateGroup,
  CreateGuest,
  PutMember,
  UpdateGroup,
  UpdateMe,
  UpdatePerson,
  type AddedPerson,
  type CloudMe,
  type CreatedAgentToken,
  type CreatedGuest,
  type Health,
  type SignInLink,
} from "@plan-presenter/protocol";
import { TooManyRequests, authRoutes, registrationOptions, verifyRegistration } from "./auth.ts";
import { ConfigError } from "./config.ts";
import { Db, SESSION_TTL_MS, type User } from "./db.ts";
import {
  IDENTITY_HEADER,
  Unauthenticated,
  allows,
  forwarded,
  requireUser,
  resolveIdentity,
  roleInGroup,
  type Identity,
  type SessionRole,
} from "./identity.ts";
import { newSecret } from "./secrets.ts";
import { VERSION } from "./version.ts";

export { SessionObject } from "./session-object.ts";

type AppEnv = {
  Bindings: Env;
  Variables: { identity: Identity; db: Db };
};

const SessionIdParam = z.string().regex(/^[a-z0-9][a-z0-9_-]{0,63}$/);

/** Session asset paths: relative, no `..`, no empty or dot segments. */
function assetKey(sessionId: string, rel: string): string {
  const segments = rel.split("/");
  if (
    rel.length === 0 ||
    rel.length > 512 ||
    rel.includes("\\") ||
    segments.some((s) => s === "" || s === "." || s === "..")
  )
    throw new NotFound(`asset ${rel}`);
  return `sessions/${sessionId}/${rel}`;
}

export function createApp(): Hono<AppEnv> {
  const app = new Hono<AppEnv>();

  app.onError((err, c) => {
    if (err instanceof Unauthenticated) return c.json({ error: err.message }, 401);
    if (err instanceof TooManyRequests) return c.json({ error: err.message }, 429);
    if (err instanceof ConfigError) {
      console.error(err);
      return c.json({ error: err.message }, 500);
    }
    return errorHandler(err, c);
  });

  app.get("/api/health", (c) =>
    c.json({ ok: true, version: VERSION, mode: "cloud" } satisfies Health),
  );

  // Signing in: no identity yet.
  app.route("/api/auth", authRoutes());

  // Every other API call: who is this?
  const identify = async (c: Context<AppEnv>, next: () => Promise<void>) => {
    const db = new Db(c.env.DB);
    c.set("db", db);
    const { identity, setCookie } = await resolveIdentity(c.req.raw, db, SESSION_TTL_MS);
    c.set("identity", identity);
    await next();
    if (setCookie) c.res.headers.append("set-cookie", setCookie);
  };
  app.use("/api/*", identify);
  app.use("/ws", identify);

  const origin = (c: Context<AppEnv>) => new URL(c.req.url).origin;
  /** Who made something, as shown to people later. */
  const byName = (id: Identity) =>
    id.kind === "user"
      ? id.user.name
      : id.kind === "agent"
        ? `agent ${id.token.name}`
        : id.guest.name;

  /** A new single-use sign-in link for `user`. */
  const newSignInLink = async (c: Context<AppEnv>, user: User): Promise<SignInLink> => {
    const token = newSecret();
    const { expiresAt } = await c.var.db.createSignInLink(user.id, byName(c.var.identity), token);
    // In the fragment: never sent to the server, so never in a log or Referer.
    return { url: `${origin(c)}/#/enroll/${token}`, expiresAt };
  };

  /** The caller's role in a group, or Forbidden (NotFound for groups they cannot see). */
  const groupRole = async (c: Context<AppEnv>, groupId: string): Promise<SessionRole> => {
    const role = await roleInGroup(c.var.identity, groupId, c.var.db);
    if (!role) throw new NotFound(`group ${groupId}`);
    return role;
  };

  /** Role in a session's group, checked against an action. */
  const sessionRole = async (
    c: Context<AppEnv>,
    sessionId: string,
    action: Action,
  ): Promise<SessionRole> => {
    const groupId = await c.var.db.sessionGroup(SessionIdParam.parse(sessionId));
    // Sessions in groups the caller is not in do not exist, as far as they know.
    if (!groupId) throw new NotFound(`session ${sessionId}`);
    const id = c.var.identity;
    const role: SessionRole | null =
      id.kind === "guest"
        ? id.guest.sessionId === sessionId
          ? "guest"
          : null
        : await roleInGroup(id, groupId, c.var.db);
    if (!role) throw new NotFound(`session ${sessionId}`);
    if (!allows(role, action)) throw new Forbidden(`a ${role} may not ${action} this session`);
    return role;
  };

  const stub = (c: Context<AppEnv>, sessionId: string) =>
    c.env.SESSIONS.get(c.env.SESSIONS.idFromName(sessionId));

  /** Pass the request to the session's DO, with the caller's identity attached. */
  const forward = async (c: Context<AppEnv>, sessionId: string, role: SessionRole) => {
    const headers = new Headers(c.req.raw.headers);
    headers.set(IDENTITY_HEADER, JSON.stringify(forwarded(c.var.identity, role)));
    return stub(c, sessionId).fetch(new Request(c.req.raw, { headers }));
  };

  // ------------------------------------------------------------------- me
  app.get("/api/me", (c) => {
    const id = c.var.identity;
    const me: CloudMe =
      id.kind === "user"
        ? { kind: "user", id: id.user.id, name: id.user.name, isAdmin: id.user.isAdmin }
        : id.kind === "guest"
          ? { kind: "guest", id: id.guest.id, name: id.guest.name, sessionId: id.guest.sessionId }
          : { kind: "agent", tokenId: id.token.id, name: id.token.name, groupId: id.token.groupId };
    return c.json(me);
  });

  // People rename themselves; a guest's name lives on their link.
  app.patch("/api/me", async (c) => {
    const id = c.var.identity;
    const { name } = UpdateMe.parse(await c.req.json());
    if (id.kind === "guest") await c.var.db.setGuestName(id.guest.id, name);
    else await c.var.db.setUserName(requireUser(id).user.id, name);
    return c.body(null, 204);
  });

  app.get("/api/me/passkeys", async (c) => {
    const { user } = requireUser(c.var.identity);
    return c.json(await c.var.db.listPasskeys(user.id));
  });

  app.post("/api/me/passkeys/options", async (c) => {
    const { user } = requireUser(c.var.identity);
    return c.json(await registrationOptions(c.var.db, c.req.raw, "add-passkey", user, user.id));
  });

  app.post("/api/me/passkeys", async (c) => {
    const { user } = requireUser(c.var.identity);
    const body = CeremonyResponse.parse(await c.req.json());
    const ch = await c.var.db.takeChallenge(body.challengeId, "add-passkey");
    if (!ch || ch.subject !== user.id) throw new Forbidden("that took too long; try again");
    await c.var.db.addPasskey(await verifyRegistration(c.req.raw, ch.challenge, body, user.id));
    return c.json(await c.var.db.listPasskeys(user.id), 201);
  });

  app.delete("/api/me/passkeys/:pid", async (c) => {
    const { user } = requireUser(c.var.identity);
    const all = await c.var.db.listPasskeys(user.id);
    if (all.length === 1 && all[0]!.id === c.req.param("pid"))
      throw new Conflict("this is your only passkey; add another before removing it");
    await c.var.db.deletePasskey(user.id, c.req.param("pid"));
    return c.json({ ok: true });
  });

  // --------------------------------------------------------------- people
  const requireAdmin = (c: Context<AppEnv>) => {
    const me = requireUser(c.var.identity);
    if (!me.user.isAdmin) throw new Forbidden("only admins can do this");
    return me;
  };

  /** Contributors and admins pick existing people to add to their groups. */
  app.get("/api/people", async (c) => {
    const { user } = requireUser(c.var.identity);
    if (!user.isAdmin && !(await c.var.db.isContributorAnywhere(user.id)))
      throw new Forbidden("only contributors and admins add people");
    return c.json(await c.var.db.listPeople());
  });

  app.patch("/api/people/:uid", async (c) => {
    requireAdmin(c);
    const { isAdmin } = UpdatePerson.parse(await c.req.json());
    await c.var.db.setAdmin(c.req.param("uid"), isAdmin);
    return c.json({ ok: true });
  });

  /**
   * A new sign-in link (new device, lost passkeys). Admins: anyone. A
   * contributor: reviewers in their groups who are not contributors or admins
   * anywhere, so nobody can take over a more trusted account.
   */
  app.post("/api/people/:uid/sign-in-links", async (c) => {
    const { user: me } = requireUser(c.var.identity);
    const target = await c.var.db.userById(c.req.param("uid"));
    if (!target) throw new NotFound(`person ${c.req.param("uid")}`);
    if (!me.isAdmin) {
      const allowed =
        !target.isAdmin &&
        !(await c.var.db.isContributorAnywhere(target.id)) &&
        (await c.var.db.sharesGroupAsContributor(me.id, target.id));
      if (!allowed)
        throw new Forbidden("only admins make sign-in links for contributors and admins");
    }
    return c.json(await newSignInLink(c, target), 201);
  });

  // --------------------------------------------------------------- groups
  app.get("/api/groups", async (c) => {
    const { user } = requireUser(c.var.identity);
    return c.json(await c.var.db.listGroups(user));
  });

  app.post("/api/groups", async (c) => {
    const me = requireAdmin(c);
    const body = CreateGroup.parse(await c.req.json());
    await c.var.db.createGroup(body, me.user.name);
    return c.json({ ok: true, id: body.id }, 201);
  });

  app.patch("/api/groups/:gid", async (c) => {
    requireAdmin(c);
    await c.var.db.updateGroup(c.req.param("gid"), UpdateGroup.parse(await c.req.json()));
    return c.json({ ok: true });
  });

  app.delete("/api/groups/:gid", async (c) => {
    requireAdmin(c);
    await c.var.db.deleteGroup(c.req.param("gid"));
    return c.json({ ok: true });
  });

  // ---------------------------------------------------------- memberships
  app.get("/api/groups/:gid/members", async (c) => {
    requireUser(c.var.identity);
    const gid = c.req.param("gid");
    await groupRole(c, gid);
    return c.json(await c.var.db.listMembers(gid));
  });

  /**
   * Admins set any role. Contributors add reviewers, and may change or remove
   * only reviewers: contributor access is granted by an admin.
   */
  const mayManageMember = async (
    c: Context<AppEnv>,
    gid: string,
    userId: string | null,
    newRole: string | null,
  ) => {
    const me = requireUser(c.var.identity);
    const role = await groupRole(c, gid);
    if (role === "admin") return me;
    if (role !== "contributor") throw new Forbidden("only contributors and admins manage members");
    const current = userId ? await c.var.db.memberRole(gid, userId) : null;
    if (newRole === "contributor" || current === "contributor")
      throw new Forbidden("only admins add, change, or remove contributors");
    return me;
  };

  /** A new person: added to the group, with a sign-in link to send them. */
  app.post("/api/groups/:gid/members", async (c) => {
    const gid = c.req.param("gid");
    const { name, role } = AddPerson.parse(await c.req.json());
    const me = await mayManageMember(c, gid, null, role);
    const person = await c.var.db.createUser({ name, isAdmin: false, createdBy: me.user.name });
    await c.var.db.putMember(gid, person.id, role, me.user.name);
    const added: AddedPerson = {
      member: await c.var.db.member(gid, person.id),
      link: await newSignInLink(c, person),
    };
    return c.json(added, 201);
  });

  /** Someone already on the instance: add them, or change their role. */
  app.put("/api/groups/:gid/members/:uid", async (c) => {
    const gid = c.req.param("gid");
    const uid = c.req.param("uid");
    const { role } = PutMember.parse(await c.req.json());
    const me = await mayManageMember(c, gid, uid, role);
    await c.var.db.putMember(gid, uid, role, me.user.name);
    return c.json(await c.var.db.member(gid, uid));
  });

  app.delete("/api/groups/:gid/members/:uid", async (c) => {
    const gid = c.req.param("gid");
    const uid = c.req.param("uid");
    await mayManageMember(c, gid, uid, null);
    await c.var.db.deleteMember(gid, uid);
    return c.json({ ok: true });
  });

  // --------------------------------------------------------- agent tokens
  const requireTokenManager = async (c: Context<AppEnv>, gid: string) => {
    const me = requireUser(c.var.identity);
    const role = await groupRole(c, gid);
    if (role !== "admin" && role !== "contributor")
      throw new Forbidden("only contributors and admins manage agent tokens");
    return me;
  };

  app.get("/api/groups/:gid/tokens", async (c) => {
    const gid = c.req.param("gid");
    await requireTokenManager(c, gid);
    return c.json(await c.var.db.listTokens(gid));
  });

  app.post("/api/groups/:gid/tokens", async (c) => {
    const gid = c.req.param("gid");
    const me = await requireTokenManager(c, gid);
    const { name } = CreateAgentToken.parse(await c.req.json());
    const secret = newSecret("pp_");
    const token = await c.var.db.createToken({
      groupId: gid,
      name,
      createdBy: me.user.name,
      secret,
    });
    return c.json({ ...token, token: secret } satisfies CreatedAgentToken, 201);
  });

  app.delete("/api/groups/:gid/tokens/:tid", async (c) => {
    const gid = c.req.param("gid");
    await requireTokenManager(c, gid);
    const token = await c.var.db.tokenById(c.req.param("tid"));
    if (!token || token.groupId !== gid) throw new NotFound(`agent token ${c.req.param("tid")}`);
    await c.var.db.deleteToken(token.id);
    return c.json({ ok: true });
  });

  // ------------------------------------------------------------- sessions
  app.get("/api/sessions", async (c) => {
    const id = c.var.identity;
    const filter = c.req.query("group");
    if (id.kind === "guest") {
      const mine = await c.var.db.sessionSummary(id.guest.sessionId);
      return c.json(filter && filter !== mine.group ? [] : [mine]);
    }
    let groups: string[] | null;
    if (id.kind === "agent") groups = [id.token.groupId];
    else if (id.user.isAdmin) groups = null;
    else groups = (await c.var.db.listGroups(id.user)).map((g) => g.id);
    if (filter) groups = groups === null || groups.includes(filter) ? [filter] : [];
    return c.json(await c.var.db.listSessions(groups));
  });

  app.post("/api/sessions", async (c) => {
    const body = CreateCloudSession.parse(await c.req.json());
    const id = c.var.identity;
    if (id.kind === "guest") throw new Forbidden("guests can't create sessions");
    const groupId = body.group ?? (id.kind === "agent" ? id.token.groupId : null);
    if (!groupId) throw new Forbidden("say which group the session belongs to (`group`)");
    const role = await groupRole(c, groupId);
    if (!allows(role, "author")) throw new Forbidden(`a ${role} may not create sessions`);
    const sessionId = body.id ?? `s-${crypto.randomUUID().replace(/-/g, "").slice(0, 12)}`;
    await c.var.db.insertSession({ id: sessionId, groupId, title: body.title });
    try {
      const { group: _group, ...input } = body;
      await stub(c, sessionId).create({ ...input, id: sessionId }, new URL(c.req.url).origin);
      // The DO wrote its first summary to D1 before returning.
      return c.json(await c.var.db.sessionSummary(sessionId), 201);
    } catch (err) {
      await c.var.db.deleteSession(sessionId);
      throw err;
    }
  });

  app.delete("/api/sessions/:id", async (c) => {
    const sid = c.req.param("id");
    await sessionRole(c, sid, "author");
    await stub(c, sid).destroy();
    await deletePrefix(c.env.FILES, `sessions/${sid}/`);
    await c.var.db.deleteSession(sid);
    return c.json({ ok: true });
  });

  // Guest links: whoever may author the session (agents too, as local `pp invite`).
  app.get("/api/sessions/:id/guests", async (c) => {
    const sid = c.req.param("id");
    await sessionRole(c, sid, "author");
    return c.json(await c.var.db.listGuests(sid));
  });

  app.post("/api/sessions/:id/guests", async (c) => {
    const sid = c.req.param("id");
    await sessionRole(c, sid, "author");
    const { name } = CreateGuest.parse(await c.req.json());
    const token = newSecret();
    const guest = await c.var.db.createGuest({
      sessionId: sid,
      name,
      createdBy: byName(c.var.identity),
      token,
    });
    return c.json({ ...guest, url: `${origin(c)}/#/guest/${token}` } satisfies CreatedGuest, 201);
  });

  app.delete("/api/sessions/:id/guests/:gid", async (c) => {
    const sid = c.req.param("id");
    await sessionRole(c, sid, "author");
    await c.var.db.deleteGuest(sid, c.req.param("gid"));
    return c.json({ ok: true });
  });

  // Session assets in R2: readers fetch, authors upload and delete.
  app.get("/api/sessions/:id/files/*", async (c) => {
    const sid = c.req.param("id");
    await sessionRole(c, sid, "read");
    const key = assetKey(sid, relPath(c));
    const obj = await c.env.FILES.get(key);
    if (!obj) throw new NotFound(`asset ${relPath(c)}`);
    const headers = new Headers();
    obj.writeHttpMetadata(headers);
    headers.set("etag", obj.httpEtag);
    headers.set("cache-control", "no-cache");
    return new Response(obj.body, { headers });
  });

  app.put("/api/sessions/:id/files/*", async (c) => {
    const sid = c.req.param("id");
    await sessionRole(c, sid, "author");
    const rel = relPath(c);
    if (!c.req.raw.body) throw new Conflict("empty upload");
    await c.env.FILES.put(assetKey(sid, rel), c.req.raw.body, {
      httpMetadata: { contentType: c.req.header("content-type") ?? "application/octet-stream" },
    });
    await stub(c, sid).notify({ type: "asset.changed", sessionId: sid, path: rel });
    return c.json({ ok: true, path: rel }, 201);
  });

  app.delete("/api/sessions/:id/files/*", async (c) => {
    const sid = c.req.param("id");
    await sessionRole(c, sid, "author");
    const rel = relPath(c);
    await c.env.FILES.delete(assetKey(sid, rel));
    await stub(c, sid).notify({ type: "asset.changed", sessionId: sid, path: rel });
    return c.json({ ok: true });
  });

  // Everything else about one session: the DO runs the shared routes and
  // applies read / review / author itself; here only membership is checked.
  app.all("/api/sessions/:id", async (c) => {
    const sid = c.req.param("id");
    return forward(c, sid, await sessionRole(c, sid, "read"));
  });
  app.all("/api/sessions/:id/*", async (c) => {
    const sid = c.req.param("id");
    return forward(c, sid, await sessionRole(c, sid, "read"));
  });

  app.post("/api/open", (c) =>
    c.json({ error: "opening folders is only available on a local host" }, 404),
  );

  app.all("/api/*", (c) =>
    c.json({ error: `no such endpoint: ${c.req.method} ${c.req.path}` }, 404),
  );

  // Live updates for one session.
  app.get("/ws", async (c) => {
    const sid = c.req.query("session");
    if (!sid) return c.json({ error: "say which session to follow (?session=<id>)" }, 400);
    return forward(c, sid, await sessionRole(c, sid, "read"));
  });

  return app;
}

function relPath(c: Context<AppEnv>): string {
  return decodeURIComponent(c.req.path.split("/files/").slice(1).join("/files/"));
}

async function deletePrefix(bucket: R2Bucket, prefix: string): Promise<void> {
  let cursor: string | undefined;
  do {
    const page = await bucket.list({ prefix, cursor });
    if (page.objects.length) await bucket.delete(page.objects.map((o) => o.key));
    cursor = page.truncated ? page.cursor : undefined;
  } while (cursor);
}

const app = createApp();

export default {
  fetch: (req, env, ctx) => app.fetch(req, env, ctx),
} satisfies ExportedHandler<Env>;
