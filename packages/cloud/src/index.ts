/**
 * plan-presenter cloud Worker.
 *
 * Cloudflare Access signs everyone in (people by email, agents by service
 * token); the Worker verifies that, looks up the caller's role in the
 * session's group (D1), and forwards per-session requests to the session's
 * Durable Object. Groups, memberships, agent tokens, the session list, and
 * session assets (R2) are served here. The UI is static assets.
 */

import { Hono, type Context } from "hono";
import { Conflict, Forbidden, NotFound, errorHandler } from "@plan-presenter/host/core";
import type { Action } from "@plan-presenter/host/core";
import {
  CreateAgentToken,
  CreateCloudSession,
  CreateGroup,
  PutMember,
  UpdateGroup,
  UpdateMe,
  type CloudMe,
  type CreatedAgentToken,
  type Health,
} from "@plan-presenter/protocol";
import { z } from "zod";
import { Unauthenticated } from "./access.ts";
import { ConfigError, accessConfig, tokenConfig } from "./config.ts";
import { Db } from "./db.ts";
import {
  IDENTITY_HEADER,
  allows,
  forwarded,
  requireUser,
  resolveIdentity,
  roleInGroup,
  type Identity,
  type SessionRole,
} from "./identity.ts";
import { CloudflareAccessTokens, TokenApiError, type ServiceTokenIssuer } from "./tokens.ts";
import { VERSION } from "./version.ts";

export { SessionObject } from "./session-object.ts";

type AppEnv = {
  Bindings: Env;
  Variables: { identity: Identity; db: Db };
};

export interface AppOptions {
  /** How agent service tokens are minted; defaults to the Cloudflare API. */
  issuer?: (env: Env) => ServiceTokenIssuer;
}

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

export function createApp(opts: AppOptions = {}): Hono<AppEnv> {
  const issuer = opts.issuer ?? ((env: Env) => new CloudflareAccessTokens(tokenConfig(env)));
  const app = new Hono<AppEnv>();

  app.onError((err, c) => {
    if (err instanceof Unauthenticated) return c.json({ error: err.message }, 401);
    if (err instanceof ConfigError || err instanceof TokenApiError) {
      console.error(err);
      return c.json({ error: err.message }, 500);
    }
    return errorHandler(err, c);
  });

  app.get("/api/health", (c) =>
    c.json({ ok: true, version: VERSION, mode: "cloud" } satisfies Health),
  );

  // Every other API call: who is this?
  app.use("/api/*", async (c, next) => {
    const db = new Db(c.env.DB);
    c.set("db", db);
    c.set("identity", await resolveIdentity(c.req.raw, accessConfig(c.env), db));
    await next();
  });
  app.use("/ws", async (c, next) => {
    const db = new Db(c.env.DB);
    c.set("db", db);
    c.set("identity", await resolveIdentity(c.req.raw, accessConfig(c.env), db));
    await next();
  });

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
    const role = await roleInGroup(c.var.identity, groupId, c.var.db);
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
        ? {
            kind: "user",
            id: id.user.id,
            email: id.user.email,
            name: id.user.name,
            isAdmin: id.isAdmin,
          }
        : { kind: "agent", tokenId: id.token.id, name: id.token.name, groupId: id.token.groupId };
    return c.json(me);
  });

  app.patch("/api/me", async (c) => {
    const { user } = requireUser(c.var.identity);
    const { name } = UpdateMe.parse(await c.req.json());
    await c.var.db.setUserName(user.id, name);
    return c.json({ ...user, name });
  });

  // --------------------------------------------------------------- groups
  app.get("/api/groups", async (c) => {
    const { user, isAdmin } = requireUser(c.var.identity);
    return c.json(await c.var.db.listGroups(user, isAdmin));
  });

  const requireAdmin = (c: Context<AppEnv>) => {
    const me = requireUser(c.var.identity);
    if (!me.isAdmin) throw new Forbidden("only admins manage groups");
    return me;
  };

  app.post("/api/groups", async (c) => {
    const me = requireAdmin(c);
    const body = CreateGroup.parse(await c.req.json());
    await c.var.db.createGroup(body, me.user.email);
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
    email: string,
    newRole: string | null,
  ) => {
    requireUser(c.var.identity);
    const role = await groupRole(c, gid);
    if (role === "admin") return;
    if (role !== "contributor") throw new Forbidden("only contributors and admins manage members");
    const current = await c.var.db.memberRole(gid, email);
    if (newRole === "contributor" || current === "contributor")
      throw new Forbidden("only admins add, change, or remove contributors");
  };

  app.put("/api/groups/:gid/members/:email", async (c) => {
    const gid = c.req.param("gid");
    const email = z.email().parse(decodeURIComponent(c.req.param("email")).toLowerCase());
    const { role } = PutMember.parse(await c.req.json());
    await mayManageMember(c, gid, email, role);
    const me = requireUser(c.var.identity);
    await c.var.db.putMember(gid, email, role, me.user.email);
    return c.json({ ok: true });
  });

  app.delete("/api/groups/:gid/members/:email", async (c) => {
    const gid = c.req.param("gid");
    const email = decodeURIComponent(c.req.param("email")).toLowerCase();
    await mayManageMember(c, gid, email, null);
    await c.var.db.deleteMember(gid, email);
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
    const issued = await issuer(c.env).create(`plan-presenter ${gid}: ${name}`);
    const token = {
      id: issued.id,
      groupId: gid,
      name,
      clientId: issued.clientId,
      createdBy: me.user.email,
      createdAt: new Date().toISOString(),
    };
    try {
      await c.var.db.insertToken(token);
    } catch (err) {
      // Never leave a working credential the instance does not know about.
      await issuer(c.env).revoke(issued.id);
      throw err;
    }
    return c.json({ ...token, clientSecret: issued.clientSecret } satisfies CreatedAgentToken, 201);
  });

  app.delete("/api/groups/:gid/tokens/:tid", async (c) => {
    const gid = c.req.param("gid");
    await requireTokenManager(c, gid);
    const token = await c.var.db.tokenById(c.req.param("tid"));
    if (!token || token.groupId !== gid) throw new NotFound(`agent token ${c.req.param("tid")}`);
    await issuer(c.env).revoke(token.id);
    await c.var.db.deleteToken(token.id);
    return c.json({ ok: true });
  });

  // ------------------------------------------------------------- sessions
  app.get("/api/sessions", async (c) => {
    const id = c.var.identity;
    const filter = c.req.query("group");
    let groups: string[] | null;
    if (id.kind === "agent") groups = [id.token.groupId];
    else if (id.isAdmin) groups = null;
    else groups = (await c.var.db.listGroups(id.user, false)).map((g) => g.id);
    if (filter) groups = groups === null || groups.includes(filter) ? [filter] : [];
    return c.json(await c.var.db.listSessions(groups));
  });

  app.post("/api/sessions", async (c) => {
    const body = CreateCloudSession.parse(await c.req.json());
    const id = c.var.identity;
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
