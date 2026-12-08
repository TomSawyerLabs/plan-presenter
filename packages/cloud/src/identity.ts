/**
 * Who is calling and what they may do.
 *
 * The Worker resolves the identity (Access JWT -> D1) and the caller's role in
 * the session's group, then hands both to the session's Durable Object in
 * `x-pp-identity`. Durable Objects are reachable only through the Worker, and
 * the Worker always sets that header itself, so the DO can trust it.
 */

import { Forbidden } from "@plan-presenter/host/core";
import type { Action, Viewer } from "@plan-presenter/host/core";
import { z } from "zod";
import type { AgentToken } from "@plan-presenter/protocol";
import { verifyAccess } from "./access.ts";
import type { AccessConfig } from "./config.ts";
import type { Db, User } from "./db.ts";

export type Identity =
  | { kind: "user"; user: User; isAdmin: boolean }
  | { kind: "agent"; token: AgentToken };

export async function resolveIdentity(req: Request, cfg: AccessConfig, db: Db): Promise<Identity> {
  const p = await verifyAccess(req, cfg);
  if (p.kind === "user") {
    const user = await db.signIn(p.email);
    return { kind: "user", user, isAdmin: cfg.ADMIN_EMAILS.includes(user.email) };
  }
  const token = await db.tokenByClientId(p.clientId);
  if (!token)
    throw new Forbidden("this service token is not a plan-presenter agent token on this instance");
  return { kind: "agent", token };
}

/** A caller's standing in one group: a member role, admin, or that group's agent. */
export const SessionRole = z.enum(["admin", "contributor", "reviewer", "agent"]);
export type SessionRole = z.infer<typeof SessionRole>;

export async function roleInGroup(
  id: Identity,
  groupId: string,
  db: Db,
): Promise<SessionRole | null> {
  if (id.kind === "agent") return id.token.groupId === groupId ? "agent" : null;
  return db.roleIn(id.user.id, groupId, id.isAdmin);
}

/** Read and review: everyone in the group. Author: agents, contributors, admins. */
export function allows(role: SessionRole, action: Action): boolean {
  return action !== "author" || role !== "reviewer";
}

/** What the Worker tells a session's Durable Object about the caller. */
export const ForwardedIdentity = z.discriminatedUnion("kind", [
  z.object({
    kind: z.literal("user"),
    id: z.string(),
    name: z.string(),
    role: SessionRole,
  }),
  z.object({
    kind: z.literal("agent"),
    id: z.string(),
    name: z.string(),
    role: z.literal("agent"),
  }),
]);
export type ForwardedIdentity = z.infer<typeof ForwardedIdentity>;

export const IDENTITY_HEADER = "x-pp-identity";

export function forwarded(id: Identity, role: SessionRole): ForwardedIdentity {
  return id.kind === "user"
    ? { kind: "user", id: id.user.id, name: displayName(id.user), role }
    : { kind: "agent", id: id.token.id, name: id.token.name, role: "agent" };
}

export function displayName(u: User): string {
  return u.name ?? u.email;
}

/**
 * The store's view of a forwarded caller. People are viewers (stamped on what
 * they write; contributors and admins moderate). Agents take the owner path,
 * as on the local host.
 */
export function viewerOf(f: ForwardedIdentity): Viewer | undefined {
  if (f.kind === "agent") return undefined;
  return { id: f.id, name: f.name, moderator: f.role === "admin" || f.role === "contributor" };
}

export function requireUser(id: Identity): Extract<Identity, { kind: "user" }> {
  if (id.kind !== "user") throw new Forbidden("only people can do this, not agent tokens");
  return id;
}
