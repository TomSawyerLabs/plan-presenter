/**
 * D1 access: people and their passkeys, sign-ins, groups, memberships, guests,
 * agent tokens, and the session index. Every query lives here, so the rest of
 * the Worker never writes SQL.
 */

import { Conflict, NotFound } from "@plan-presenter/host/core";
import type {
  AgentToken,
  EffectiveRole,
  Group,
  GroupRole,
  Guest,
  Member,
  Passkey,
  Person,
  SessionSummary,
} from "@plan-presenter/protocol";
import { hashSecret, newId } from "./secrets.ts";

export interface User {
  id: string;
  name: string;
  isAdmin: boolean;
  createdAt: string;
  lastSeenAt: string | null;
}

interface UserRow {
  id: string;
  name: string;
  is_admin: number;
  created_at: string;
  last_seen_at: string | null;
}

const toUser = (r: UserRow): User => ({
  id: r.id,
  name: r.name,
  isAdmin: r.is_admin === 1,
  createdAt: r.created_at,
  lastSeenAt: r.last_seen_at,
});

/** A stored passkey, as WebAuthn verification needs it. */
export interface StoredPasskey {
  id: string;
  userId: string;
  publicKey: string;
  counter: number;
  transports: string[];
}

export type NewPasskey = StoredPasskey & { label: string };

export type ChallengePurpose = "setup" | "enroll" | "sign-in" | "add-passkey";

/** Who a signed-in browser belongs to. */
export type SignedIn = { kind: "user"; user: User } | { kind: "guest"; guest: Guest };

/** Last-seen is a hint for "has this person visited"; refresh it at most hourly. */
const SEEN_REFRESH_MS = 60 * 60 * 1000;
/** Sign-ins last 30 days from the last visit; the expiry moves at most daily. */
export const SESSION_TTL_MS = 30 * 24 * 60 * 60 * 1000;
const SESSION_REFRESH_MS = 24 * 60 * 60 * 1000;
export const SIGN_IN_LINK_TTL_MS = 7 * 24 * 60 * 60 * 1000;
const CHALLENGE_TTL_MS = 5 * 60 * 1000;

const now = () => new Date().toISOString();
const later = (ms: number) => new Date(Date.now() + ms).toISOString();
const stale = (iso: string | null, ms: number) => !iso || Date.parse(iso) < Date.now() - ms;

export class Db {
  constructor(private db: D1Database) {}

  // --------------------------------------------------------------- people

  async userById(id: string): Promise<User | null> {
    const r = await this.db.prepare("SELECT * FROM users WHERE id = ?").bind(id).first<UserRow>();
    return r ? toUser(r) : null;
  }

  async adminExists(): Promise<boolean> {
    return (await this.db.prepare("SELECT 1 FROM users WHERE is_admin = 1").first()) !== null;
  }

  async createUser(u: { name: string; isAdmin: boolean; createdBy: string }): Promise<User> {
    const r = await this.db
      .prepare(
        `INSERT INTO users (id, name, is_admin, created_at, created_by) VALUES (?, ?, ?, ?, ?)
         RETURNING *`,
      )
      .bind(newId("u"), u.name, u.isAdmin ? 1 : 0, now(), u.createdBy)
      .first<UserRow>();
    return toUser(r!);
  }

  async setUserName(id: string, name: string): Promise<void> {
    await this.db.prepare("UPDATE users SET name = ? WHERE id = ?").bind(name, id).run();
  }

  async setAdmin(id: string, isAdmin: boolean): Promise<void> {
    if (!isAdmin) {
      const others = await this.db
        .prepare("SELECT COUNT(*) AS n FROM users WHERE is_admin = 1 AND id <> ?")
        .bind(id)
        .first<{ n: number }>();
      if (!others?.n) throw new Conflict("this is the last admin; make someone else admin first");
    }
    const r = await this.db
      .prepare("UPDATE users SET is_admin = ? WHERE id = ?")
      .bind(isAdmin ? 1 : 0, id)
      .run();
    if (r.meta.changes === 0) throw new NotFound(`person ${id}`);
  }

  async listPeople(): Promise<Person[]> {
    const rows = await this.db
      .prepare("SELECT id, name, is_admin FROM users ORDER BY name")
      .all<{ id: string; name: string; is_admin: number }>();
    return rows.results.map((r) => ({ id: r.id, name: r.name, isAdmin: r.is_admin === 1 }));
  }

  /** True when the person is a contributor in any group. */
  async isContributorAnywhere(userId: string): Promise<boolean> {
    return (
      (await this.db
        .prepare("SELECT 1 FROM memberships WHERE user_id = ? AND role = 'contributor'")
        .bind(userId)
        .first()) !== null
    );
  }

  /** True when `contributorId` is a contributor in a group `userId` belongs to. */
  async sharesGroupAsContributor(contributorId: string, userId: string): Promise<boolean> {
    return (
      (await this.db
        .prepare(
          `SELECT 1 FROM memberships a JOIN memberships b ON a.group_id = b.group_id
            WHERE a.user_id = ? AND a.role = 'contributor' AND b.user_id = ?`,
        )
        .bind(contributorId, userId)
        .first()) !== null
    );
  }

  // ------------------------------------------------------------- passkeys

  private insertPasskey(p: NewPasskey): D1PreparedStatement {
    return this.db
      .prepare(
        `INSERT INTO passkeys (id, user_id, public_key, counter, transports, label, created_at)
         VALUES (?, ?, ?, ?, ?, ?, ?)`,
      )
      .bind(p.id, p.userId, p.publicKey, p.counter, JSON.stringify(p.transports), p.label, now());
  }

  async addPasskey(p: NewPasskey): Promise<void> {
    await this.insertPasskey(p).run();
  }

  /** A new person and their first passkey, in one transaction. */
  async createUserWithPasskey(
    u: { id: string; name: string; isAdmin: boolean; createdBy: string },
    p: NewPasskey,
  ): Promise<User> {
    await this.db.batch([
      this.db
        .prepare(
          "INSERT INTO users (id, name, is_admin, created_at, created_by) VALUES (?, ?, ?, ?, ?)",
        )
        .bind(u.id, u.name, u.isAdmin ? 1 : 0, now(), u.createdBy),
      this.insertPasskey(p),
    ]);
    return (await this.userById(u.id))!;
  }

  async passkey(id: string): Promise<StoredPasskey | null> {
    const r = await this.db
      .prepare("SELECT id, user_id, public_key, counter, transports FROM passkeys WHERE id = ?")
      .bind(id)
      .first<{
        id: string;
        user_id: string;
        public_key: string;
        counter: number;
        transports: string;
      }>();
    return r
      ? {
          id: r.id,
          userId: r.user_id,
          publicKey: r.public_key,
          counter: r.counter,
          transports: JSON.parse(r.transports) as string[],
        }
      : null;
  }

  async passkeyIdsOf(userId: string): Promise<{ id: string; transports: string[] }[]> {
    const rows = await this.db
      .prepare("SELECT id, transports FROM passkeys WHERE user_id = ?")
      .bind(userId)
      .all<{ id: string; transports: string }>();
    return rows.results.map((r) => ({
      id: r.id,
      transports: JSON.parse(r.transports) as string[],
    }));
  }

  async listPasskeys(userId: string): Promise<Passkey[]> {
    const rows = await this.db
      .prepare(
        "SELECT id, label, created_at, last_used_at FROM passkeys WHERE user_id = ? ORDER BY created_at",
      )
      .bind(userId)
      .all<{ id: string; label: string; created_at: string; last_used_at: string | null }>();
    return rows.results.map((r) => ({
      id: r.id,
      label: r.label,
      createdAt: r.created_at,
      lastUsedAt: r.last_used_at,
    }));
  }

  async passkeyUsed(id: string, counter: number): Promise<void> {
    await this.db
      .prepare("UPDATE passkeys SET counter = ?, last_used_at = ? WHERE id = ?")
      .bind(counter, now(), id)
      .run();
  }

  async deletePasskey(userId: string, id: string): Promise<void> {
    const r = await this.db
      .prepare("DELETE FROM passkeys WHERE id = ? AND user_id = ?")
      .bind(id, userId)
      .run();
    if (r.meta.changes === 0) throw new NotFound(`passkey ${id}`);
  }

  // ------------------------------------------------------- sign-in links

  /** A new single-use link for `userId`; returns the token to put in the URL. */
  async createSignInLink(
    userId: string,
    createdBy: string,
    token: string,
  ): Promise<{ expiresAt: string }> {
    const expiresAt = later(SIGN_IN_LINK_TTL_MS);
    await this.db
      .prepare(
        `INSERT INTO sign_in_links (token_hash, user_id, created_by, created_at, expires_at)
         VALUES (?, ?, ?, ?, ?)`,
      )
      .bind(await hashSecret(token), userId, createdBy, now(), expiresAt)
      .run();
    return { expiresAt };
  }

  /** The person a live sign-in link is for, or null. */
  async signInLinkUser(token: string): Promise<User | null> {
    const r = await this.db
      .prepare(
        `SELECT u.* FROM sign_in_links l JOIN users u ON u.id = l.user_id
          WHERE l.token_hash = ? AND l.expires_at > ?`,
      )
      .bind(await hashSecret(token), now())
      .first<UserRow>();
    return r ? toUser(r) : null;
  }

  /** Use up a link; false if it was already used or has expired. */
  async consumeSignInLink(token: string, userId: string): Promise<boolean> {
    const r = await this.db
      .prepare("DELETE FROM sign_in_links WHERE token_hash = ? AND user_id = ? AND expires_at > ?")
      .bind(await hashSecret(token), userId, now())
      .run();
    return r.meta.changes === 1;
  }

  // ----------------------------------------------------------- challenges

  async saveChallenge(
    purpose: ChallengePurpose,
    challenge: string,
    subject: string | null,
  ): Promise<string> {
    const id = newId("ch");
    await this.db
      .prepare(
        "INSERT INTO challenges (id, challenge, purpose, subject, expires_at) VALUES (?, ?, ?, ?, ?)",
      )
      .bind(id, challenge, purpose, subject, later(CHALLENGE_TTL_MS))
      .run();
    // Expired ones are swept here rather than on a schedule.
    await this.db.prepare("DELETE FROM challenges WHERE expires_at < ?").bind(now()).run();
    return id;
  }

  /** Takes a live challenge out (single use), or null. */
  async takeChallenge(
    id: string,
    purpose: ChallengePurpose,
  ): Promise<{ challenge: string; subject: string | null } | null> {
    const r = await this.db
      .prepare(
        `DELETE FROM challenges WHERE id = ? AND purpose = ? AND expires_at > ?
         RETURNING challenge, subject`,
      )
      .bind(id, purpose, now())
      .first<{ challenge: string; subject: string | null }>();
    return r ?? null;
  }

  // --------------------------------------------------- signed-in browsers

  async startSession(who: { userId: string } | { guestId: string }, token: string): Promise<void> {
    await this.db
      .prepare(
        `INSERT INTO auth_sessions (token_hash, user_id, guest_id, created_at, expires_at)
         VALUES (?, ?, ?, ?, ?)`,
      )
      .bind(
        await hashSecret(token),
        "userId" in who ? who.userId : null,
        "guestId" in who ? who.guestId : null,
        now(),
        later(SESSION_TTL_MS),
      )
      .run();
  }

  /**
   * Who a session cookie belongs to; extends the sign-in when it is more than
   * a day old (`refreshed` tells the caller to re-send the cookie).
   */
  async session(token: string): Promise<(SignedIn & { refreshed: boolean }) | null> {
    const hash = await hashSecret(token);
    const r = await this.db
      .prepare(
        `SELECT s.user_id, s.guest_id, s.expires_at FROM auth_sessions s
          WHERE s.token_hash = ? AND s.expires_at > ?`,
      )
      .bind(hash, now())
      .first<{ user_id: string | null; guest_id: string | null; expires_at: string }>();
    if (!r) return null;
    let refreshed = false;
    if (Date.parse(r.expires_at) < Date.now() + SESSION_TTL_MS - SESSION_REFRESH_MS) {
      await this.db
        .prepare("UPDATE auth_sessions SET expires_at = ? WHERE token_hash = ?")
        .bind(later(SESSION_TTL_MS), hash)
        .run();
      refreshed = true;
    }
    if (r.user_id) {
      const user = await this.userById(r.user_id);
      if (!user) return null;
      await this.markUserSeen(user);
      return { kind: "user", user, refreshed };
    }
    const guest = await this.guestById(r.guest_id!);
    if (!guest) return null;
    await this.markGuestSeen(guest);
    return { kind: "guest", guest, refreshed };
  }

  async endSession(token: string): Promise<void> {
    await this.db
      .prepare("DELETE FROM auth_sessions WHERE token_hash = ?")
      .bind(await hashSecret(token))
      .run();
  }

  private async markUserSeen(user: User): Promise<void> {
    if (!stale(user.lastSeenAt, SEEN_REFRESH_MS)) return;
    const ts = now();
    await this.db.prepare("UPDATE users SET last_seen_at = ? WHERE id = ?").bind(ts, user.id).run();
    user.lastSeenAt = ts;
  }

  // --------------------------------------------------------------- groups

  /** Groups the caller can see (admins: all), with their role and session count. */
  async listGroups(user: User): Promise<Group[]> {
    const rows = await this.db
      .prepare(
        `SELECT g.id, g.name, g.description, g.created_at, m.role,
                (SELECT COUNT(*) FROM sessions s WHERE s.group_id = g.id) AS session_count
           FROM groups g
           LEFT JOIN memberships m ON m.group_id = g.id AND m.user_id = ?
          WHERE ? OR m.role IS NOT NULL
          ORDER BY g.name`,
      )
      .bind(user.id, user.isAdmin ? 1 : 0)
      .all<{
        id: string;
        name: string;
        description: string;
        created_at: string;
        role: GroupRole | null;
        session_count: number;
      }>();
    return rows.results.map((r) => ({
      id: r.id,
      name: r.name,
      description: r.description,
      createdAt: r.created_at,
      role: user.isAdmin ? "admin" : r.role!,
      sessionCount: r.session_count,
    }));
  }

  async groupExists(id: string): Promise<boolean> {
    return (await this.db.prepare("SELECT 1 FROM groups WHERE id = ?").bind(id).first()) !== null;
  }

  async createGroup(
    g: { id: string; name: string; description: string },
    by: string,
  ): Promise<void> {
    if (await this.groupExists(g.id)) throw new Conflict(`group ${g.id} exists`);
    await this.db
      .prepare(
        "INSERT INTO groups (id, name, description, created_at, created_by) VALUES (?, ?, ?, ?, ?)",
      )
      .bind(g.id, g.name, g.description, now(), by)
      .run();
  }

  async updateGroup(id: string, patch: { name?: string; description?: string }): Promise<void> {
    const r = await this.db
      .prepare(
        `UPDATE groups SET name = COALESCE(?, name), description = COALESCE(?, description)
          WHERE id = ?`,
      )
      .bind(patch.name ?? null, patch.description ?? null, id)
      .run();
    if (r.meta.changes === 0) throw new NotFound(`group ${id}`);
  }

  /** Only an empty group goes: its sessions and agent tokens must be removed first. */
  async deleteGroup(id: string): Promise<void> {
    const busy = await this.db
      .prepare(
        `SELECT (SELECT COUNT(*) FROM sessions WHERE group_id = ?1) AS sessions,
                (SELECT COUNT(*) FROM agent_tokens WHERE group_id = ?1) AS tokens`,
      )
      .bind(id)
      .first<{ sessions: number; tokens: number }>();
    if (busy && (busy.sessions > 0 || busy.tokens > 0))
      throw new Conflict(
        `group ${id} still has ${busy.sessions} session(s) and ${busy.tokens} agent token(s)`,
      );
    const r = await this.db.prepare("DELETE FROM groups WHERE id = ?").bind(id).run();
    if (r.meta.changes === 0) throw new NotFound(`group ${id}`);
  }

  // ---------------------------------------------------------- memberships

  /** The person's role in a group, or null when they are not a member. */
  async roleIn(user: User, groupId: string): Promise<EffectiveRole | null> {
    if (user.isAdmin) return (await this.groupExists(groupId)) ? "admin" : null;
    return this.memberRole(groupId, user.id);
  }

  async listMembers(groupId: string): Promise<Member[]> {
    const rows = await this.db
      .prepare(
        `SELECT u.id, u.name, u.last_seen_at, m.role, m.added_at, m.added_by,
                EXISTS (SELECT 1 FROM passkeys p WHERE p.user_id = u.id) AS has_passkey
           FROM memberships m JOIN users u ON u.id = m.user_id
          WHERE m.group_id = ?
          ORDER BY m.role, u.name`,
      )
      .bind(groupId)
      .all<{
        id: string;
        name: string;
        last_seen_at: string | null;
        role: GroupRole;
        added_at: string;
        added_by: string;
        has_passkey: number;
      }>();
    return rows.results.map((r) => ({
      userId: r.id,
      name: r.name,
      role: r.role,
      addedAt: r.added_at,
      addedBy: r.added_by,
      lastSeenAt: r.last_seen_at,
      hasPasskey: r.has_passkey === 1,
    }));
  }

  async member(groupId: string, userId: string): Promise<Member> {
    const m = (await this.listMembers(groupId)).find((x) => x.userId === userId);
    if (!m) throw new NotFound(`person ${userId} in group ${groupId}`);
    return m;
  }

  async memberRole(groupId: string, userId: string): Promise<GroupRole | null> {
    const r = await this.db
      .prepare("SELECT role FROM memberships WHERE group_id = ? AND user_id = ?")
      .bind(groupId, userId)
      .first<{ role: GroupRole }>();
    return r?.role ?? null;
  }

  async putMember(groupId: string, userId: string, role: GroupRole, by: string): Promise<void> {
    if (!(await this.userById(userId))) throw new NotFound(`person ${userId}`);
    await this.db
      .prepare(
        `INSERT INTO memberships (group_id, user_id, role, added_by, added_at) VALUES (?, ?, ?, ?, ?)
         ON CONFLICT(group_id, user_id) DO UPDATE SET role = excluded.role`,
      )
      .bind(groupId, userId, role, by, now())
      .run();
  }

  async deleteMember(groupId: string, userId: string): Promise<void> {
    const r = await this.db
      .prepare("DELETE FROM memberships WHERE group_id = ? AND user_id = ?")
      .bind(groupId, userId)
      .run();
    if (r.meta.changes === 0) throw new NotFound(`person ${userId} is not in group ${groupId}`);
  }

  // ------------------------------------------------------------- sessions

  async sessionGroup(sessionId: string): Promise<string | null> {
    const r = await this.db
      .prepare("SELECT group_id FROM sessions WHERE id = ?")
      .bind(sessionId)
      .first<{ group_id: string }>();
    return r?.group_id ?? null;
  }

  async insertSession(s: { id: string; groupId: string; title: string }): Promise<void> {
    if (await this.sessionGroup(s.id)) throw new Conflict(`session ${s.id} exists`);
    const ts = now();
    await this.db
      .prepare(
        `INSERT INTO sessions (id, group_id, title, status, created_at, updated_at)
         VALUES (?, ?, ?, 'drafting', ?, ?)`,
      )
      .bind(s.id, s.groupId, s.title, ts, ts)
      .run();
  }

  /** Written by the session's Durable Object whenever its summary changes. */
  async saveSummary(s: SessionSummary): Promise<void> {
    await this.db
      .prepare(
        `UPDATE sessions SET title = ?, status = ?, updated_at = ?, summary_json = ? WHERE id = ?`,
      )
      .bind(s.title, s.status, s.updatedAt, JSON.stringify(s), s.id)
      .run();
  }

  async sessionSummary(sessionId: string): Promise<SessionSummary> {
    const r = await this.db
      .prepare("SELECT group_id, summary_json FROM sessions WHERE id = ?")
      .bind(sessionId)
      .first<{ group_id: string; summary_json: string | null }>();
    if (!r?.summary_json) throw new NotFound(`session ${sessionId}`);
    return { ...(JSON.parse(r.summary_json) as SessionSummary), group: r.group_id };
  }

  async deleteSession(sessionId: string): Promise<void> {
    await this.db.prepare("DELETE FROM sessions WHERE id = ?").bind(sessionId).run();
  }

  /** Summaries of the sessions in the given groups (null: every group), newest first. */
  async listSessions(groupIds: string[] | null): Promise<SessionSummary[]> {
    if (groupIds !== null && groupIds.length === 0) return [];
    const where =
      groupIds === null ? "" : `WHERE group_id IN (${groupIds.map(() => "?").join(", ")})`;
    const rows = await this.db
      .prepare(`SELECT id, group_id, summary_json FROM sessions ${where} ORDER BY updated_at DESC`)
      .bind(...(groupIds ?? []))
      .all<{ id: string; group_id: string; summary_json: string | null }>();
    return rows.results.flatMap((r) => {
      // A session whose DO has not reported yet (mid-create) is not listed.
      if (!r.summary_json) return [];
      return [{ ...(JSON.parse(r.summary_json) as SessionSummary), group: r.group_id }];
    });
  }

  // --------------------------------------------------------------- guests

  async createGuest(g: {
    sessionId: string;
    name: string;
    createdBy: string;
    token: string;
  }): Promise<Guest> {
    const r = await this.db
      .prepare(
        `INSERT INTO guests (id, session_id, name, token_hash, created_by, created_at)
         VALUES (?, ?, ?, ?, ?, ?) RETURNING *`,
      )
      .bind(newId("g"), g.sessionId, g.name, await hashSecret(g.token), g.createdBy, now())
      .first<GuestRow>();
    return toGuest(r!);
  }

  async guestById(id: string): Promise<Guest | null> {
    const r = await this.db.prepare("SELECT * FROM guests WHERE id = ?").bind(id).first<GuestRow>();
    return r ? toGuest(r) : null;
  }

  async setGuestName(id: string, name: string): Promise<void> {
    await this.db.prepare("UPDATE guests SET name = ? WHERE id = ?").bind(name, id).run();
  }

  async guestByToken(token: string): Promise<Guest | null> {
    const r = await this.db
      .prepare("SELECT * FROM guests WHERE token_hash = ?")
      .bind(await hashSecret(token))
      .first<GuestRow>();
    return r ? toGuest(r) : null;
  }

  async listGuests(sessionId: string): Promise<Guest[]> {
    const rows = await this.db
      .prepare("SELECT * FROM guests WHERE session_id = ? ORDER BY created_at")
      .bind(sessionId)
      .all<GuestRow>();
    return rows.results.map(toGuest);
  }

  /** Revoking a guest also signs out every browser that used the link. */
  async deleteGuest(sessionId: string, id: string): Promise<void> {
    const r = await this.db
      .prepare("DELETE FROM guests WHERE id = ? AND session_id = ?")
      .bind(id, sessionId)
      .run();
    if (r.meta.changes === 0) throw new NotFound(`guest ${id}`);
  }

  private async markGuestSeen(guest: Guest): Promise<void> {
    if (!stale(guest.lastSeenAt, SEEN_REFRESH_MS)) return;
    const ts = now();
    await this.db
      .prepare("UPDATE guests SET last_seen_at = ? WHERE id = ?")
      .bind(ts, guest.id)
      .run();
    guest.lastSeenAt = ts;
  }

  // --------------------------------------------------------- agent tokens

  async listTokens(groupId: string): Promise<AgentToken[]> {
    const rows = await this.db
      .prepare("SELECT * FROM agent_tokens WHERE group_id = ? ORDER BY created_at")
      .bind(groupId)
      .all<TokenRow>();
    return rows.results.map(toToken);
  }

  /** The agent token behind a bearer secret; marks it used (at most hourly). */
  async tokenBySecret(secret: string): Promise<AgentToken | null> {
    const r = await this.db
      .prepare("SELECT * FROM agent_tokens WHERE token_hash = ?")
      .bind(await hashSecret(secret))
      .first<TokenRow>();
    if (!r) return null;
    if (stale(r.last_used_at, SEEN_REFRESH_MS)) {
      r.last_used_at = now();
      await this.db
        .prepare("UPDATE agent_tokens SET last_used_at = ? WHERE id = ?")
        .bind(r.last_used_at, r.id)
        .run();
    }
    return toToken(r);
  }

  async tokenById(id: string): Promise<AgentToken | null> {
    const r = await this.db
      .prepare("SELECT * FROM agent_tokens WHERE id = ?")
      .bind(id)
      .first<TokenRow>();
    return r ? toToken(r) : null;
  }

  async createToken(t: {
    groupId: string;
    name: string;
    createdBy: string;
    secret: string;
  }): Promise<AgentToken> {
    const r = await this.db
      .prepare(
        `INSERT INTO agent_tokens (id, group_id, name, token_hash, created_by, created_at)
         VALUES (?, ?, ?, ?, ?, ?) RETURNING *`,
      )
      .bind(newId("at"), t.groupId, t.name, await hashSecret(t.secret), t.createdBy, now())
      .first<TokenRow>();
    return toToken(r!);
  }

  async deleteToken(id: string): Promise<void> {
    await this.db.prepare("DELETE FROM agent_tokens WHERE id = ?").bind(id).run();
  }
}

interface GuestRow {
  id: string;
  session_id: string;
  name: string;
  created_by: string;
  created_at: string;
  last_seen_at: string | null;
}

const toGuest = (r: GuestRow): Guest => ({
  id: r.id,
  sessionId: r.session_id,
  name: r.name,
  createdBy: r.created_by,
  createdAt: r.created_at,
  lastSeenAt: r.last_seen_at,
});

interface TokenRow {
  id: string;
  group_id: string;
  name: string;
  created_by: string;
  created_at: string;
  last_used_at: string | null;
}

const toToken = (r: TokenRow): AgentToken => ({
  id: r.id,
  groupId: r.group_id,
  name: r.name,
  createdBy: r.created_by,
  createdAt: r.created_at,
  lastUsedAt: r.last_used_at,
});
