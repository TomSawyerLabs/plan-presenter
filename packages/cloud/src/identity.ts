/**
 * Who is calling and what they may do.
 *
 * Agents send `Authorization: Bearer pp_…`. People and guests carry the
 * session cookie set when they signed in (passkey or guest link). The Worker
 * resolves that, works out the caller's role for the session's group, and
 * hands both to the session's Durable Object in `x-pp-identity`. Durable
 * Objects are reachable only through the Worker, and the Worker always sets
 * that header itself, so the DO can trust it.
 */

import { Forbidden } from "@plan-presenter/host/core";
import type { Action, Viewer } from "@plan-presenter/host/core";
import { z } from "zod";
import type { AgentToken, Guest } from "@plan-presenter/protocol";
import type { Db, User } from "./db.ts";

export class Unauthenticated extends Error {
  override name = "Unauthenticated";
}

export type Identity =
  | { kind: "user"; user: User }
  | { kind: "guest"; guest: Guest }
  | { kind: "agent"; token: AgentToken };

/** `__Host-`: Secure, Path=/, no Domain, so only this exact origin sets or reads it. */
export const SESSION_COOKIE = "__Host-pp-session";

export function sessionCookie(token: string, maxAgeMs: number): string {
  return `${SESSION_COOKIE}=${token}; Path=/; HttpOnly; Secure; SameSite=Lax; Max-Age=${Math.floor(maxAgeMs / 1000)}`;
}

export const clearedSessionCookie = `${SESSION_COOKIE}=; Path=/; HttpOnly; Secure; SameSite=Lax; Max-Age=0`;

export function cookieValue(req: Request, name: string): string | null {
  for (const part of (req.headers.get("cookie") ?? "").split(";")) {
    const eq = part.indexOf("=");
    if (eq > 0 && part.slice(0, eq).trim() === name) return part.slice(eq + 1).trim();
  }
  return null;
}

/**
 * Cookies ride along on cross-site requests, so anything that changes state
 * (and every WebSocket) must come from this origin. Bearer tokens don't ride
 * along, so agents are exempt.
 */
export function checkOrigin(req: Request): void {
  const safe = req.method === "GET" || req.method === "HEAD";
  const upgrade = req.headers.get("upgrade")?.toLowerCase() === "websocket";
  if (safe && !upgrade) return;
  const origin = req.headers.get("origin");
  if (origin !== new URL(req.url).origin)
    throw new Forbidden(`cross-origin request refused (origin ${origin ?? "missing"})`);
}

export interface Resolved {
  identity: Identity;
  /** A refreshed session cookie to send back, when the sign-in was extended. */
  setCookie?: string;
}

export async function resolveIdentity(req: Request, db: Db, ttlMs: number): Promise<Resolved> {
  const auth = req.headers.get("authorization");
  if (auth) {
    const m = /^Bearer\s+(\S+)$/i.exec(auth);
    if (!m) throw new Unauthenticated("Authorization must be `Bearer <agent token>`");
    const token = await db.tokenBySecret(m[1]!);
    if (!token) throw new Unauthenticated("unknown or revoked agent token");
    return { identity: { kind: "agent", token } };
  }
  const cookie = cookieValue(req, SESSION_COOKIE);
  if (!cookie) throw new Unauthenticated("not signed in");
  checkOrigin(req);
  const s = await db.session(cookie);
  if (!s) throw new Unauthenticated("signed out or expired; sign in again");
  const identity: Identity = s.kind === "user" ? { kind: "user", user: s.user } : s;
  return { identity, setCookie: s.refreshed ? sessionCookie(cookie, ttlMs) : undefined };
}

/** A caller's standing for one session: a member role, admin, its group's agent, or its guest. */
export const SessionRole = z.enum(["admin", "contributor", "reviewer", "agent", "guest"]);
export type SessionRole = z.infer<typeof SessionRole>;

/** The caller's role in a group (guests belong to no group). */
export async function roleInGroup(
  id: Identity,
  groupId: string,
  db: Db,
): Promise<SessionRole | null> {
  if (id.kind === "agent") return id.token.groupId === groupId ? "agent" : null;
  if (id.kind === "guest") return null;
  return db.roleIn(id.user, groupId);
}

/** Read and review: everyone who can see the session. Author: agents, contributors, admins. */
export function allows(role: SessionRole, action: Action): boolean {
  return action !== "author" || (role !== "reviewer" && role !== "guest");
}

/** What the Worker tells a session's Durable Object about the caller. */
export const ForwardedIdentity = z.object({
  kind: z.enum(["user", "guest", "agent"]),
  id: z.string(),
  name: z.string(),
  role: SessionRole,
});
export type ForwardedIdentity = z.infer<typeof ForwardedIdentity>;

export const IDENTITY_HEADER = "x-pp-identity";

export function forwarded(id: Identity, role: SessionRole): ForwardedIdentity {
  switch (id.kind) {
    case "user":
      return { kind: "user", id: id.user.id, name: id.user.name, role };
    case "guest":
      return { kind: "guest", id: id.guest.id, name: id.guest.name, role: "guest" };
    case "agent":
      return { kind: "agent", id: id.token.id, name: id.token.name, role: "agent" };
  }
}

/**
 * The store's view of a forwarded caller. People and guests are viewers
 * (stamped on what they write; contributors and admins moderate). Agents take
 * the owner path, as on the local host.
 */
export function viewerOf(f: ForwardedIdentity): Viewer | undefined {
  if (f.kind === "agent") return undefined;
  return { id: f.id, name: f.name, moderator: f.role === "admin" || f.role === "contributor" };
}

export function requireUser(id: Identity): Extract<Identity, { kind: "user" }> {
  if (id.kind !== "user") throw new Forbidden("only signed-in members can do this");
  return id;
}
