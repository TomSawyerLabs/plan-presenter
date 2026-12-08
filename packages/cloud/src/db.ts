/**
 * D1 access: people, groups, memberships, agent tokens, and the session index.
 * Every query lives here, so the rest of the Worker never writes SQL.
 */

import { Conflict, NotFound } from "@plan-presenter/host/core";
import type {
  AgentToken,
  EffectiveRole,
  Group,
  GroupRole,
  Member,
  SessionSummary,
} from "@plan-presenter/protocol";

export interface User {
  id: string;
  email: string;
  name: string | null;
  createdAt: string;
  lastSeenAt: string | null;
}

interface UserRow {
  id: string;
  email: string;
  name: string | null;
  created_at: string;
  last_seen_at: string | null;
}

const toUser = (r: UserRow): User => ({
  id: r.id,
  email: r.email,
  name: r.name,
  createdAt: r.created_at,
  lastSeenAt: r.last_seen_at,
});

/** Last-seen is a hint for "has this person visited"; refresh it at most hourly. */
const SEEN_REFRESH_MS = 60 * 60 * 1000;

const now = () => new Date().toISOString();
const newId = (prefix: string) => `${prefix}_${crypto.randomUUID().replace(/-/g, "").slice(0, 16)}`;

export class Db {
  constructor(private db: D1Database) {}

  // --------------------------------------------------------------- people

  async userByEmail(email: string): Promise<User | null> {
    const r = await this.db
      .prepare("SELECT * FROM users WHERE email = ?")
      .bind(email.toLowerCase())
      .first<UserRow>();
    return r ? toUser(r) : null;
  }

  /** The person behind a sign-in, created on first visit; marks them seen. */
  async signIn(email: string): Promise<User> {
    const ts = now();
    const existing = await this.userByEmail(email);
    if (!existing) {
      const r = await this.db
        .prepare(
          `INSERT INTO users (id, email, created_at, last_seen_at) VALUES (?, ?, ?, ?)
           ON CONFLICT(email) DO UPDATE SET last_seen_at = excluded.last_seen_at
           RETURNING *`,
        )
        .bind(newId("u"), email.toLowerCase(), ts, ts)
        .first<UserRow>();
      return toUser(r!);
    }
    if (!existing.lastSeenAt || Date.parse(existing.lastSeenAt) < Date.now() - SEEN_REFRESH_MS) {
      await this.db
        .prepare("UPDATE users SET last_seen_at = ? WHERE id = ?")
        .bind(ts, existing.id)
        .run();
      existing.lastSeenAt = ts;
    }
    return existing;
  }

  /** A person added to a group before they have ever signed in. */
  async ensureUser(email: string): Promise<User> {
    const r = await this.db
      .prepare(
        `INSERT INTO users (id, email, created_at) VALUES (?, ?, ?)
         ON CONFLICT(email) DO UPDATE SET email = excluded.email
         RETURNING *`,
      )
      .bind(newId("u"), email.toLowerCase(), now())
      .first<UserRow>();
    return toUser(r!);
  }

  async setUserName(id: string, name: string): Promise<void> {
    await this.db.prepare("UPDATE users SET name = ? WHERE id = ?").bind(name, id).run();
  }

  // --------------------------------------------------------------- groups

  /** Groups the caller can see (admins: all), with their role and session count. */
  async listGroups(user: User, isAdmin: boolean): Promise<Group[]> {
    const rows = await this.db
      .prepare(
        `SELECT g.id, g.name, g.description, g.created_at, m.role,
                (SELECT COUNT(*) FROM sessions s WHERE s.group_id = g.id) AS session_count
           FROM groups g
           LEFT JOIN memberships m ON m.group_id = g.id AND m.user_id = ?
          WHERE ? OR m.role IS NOT NULL
          ORDER BY g.name`,
      )
      .bind(user.id, isAdmin ? 1 : 0)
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
      role: isAdmin ? "admin" : r.role!,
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

  /** The caller's role in a group, or null when they are not a member. */
  async roleIn(userId: string, groupId: string, isAdmin: boolean): Promise<EffectiveRole | null> {
    if (isAdmin) return (await this.groupExists(groupId)) ? "admin" : null;
    const r = await this.db
      .prepare("SELECT role FROM memberships WHERE user_id = ? AND group_id = ?")
      .bind(userId, groupId)
      .first<{ role: GroupRole }>();
    return r?.role ?? null;
  }

  async listMembers(groupId: string): Promise<Member[]> {
    const rows = await this.db
      .prepare(
        `SELECT u.id, u.email, u.name, u.last_seen_at, m.role, m.added_at, m.added_by
           FROM memberships m JOIN users u ON u.id = m.user_id
          WHERE m.group_id = ?
          ORDER BY m.role, u.email`,
      )
      .bind(groupId)
      .all<{
        id: string;
        email: string;
        name: string | null;
        last_seen_at: string | null;
        role: GroupRole;
        added_at: string;
        added_by: string;
      }>();
    return rows.results.map((r) => ({
      userId: r.id,
      email: r.email,
      name: r.name,
      role: r.role,
      addedAt: r.added_at,
      addedBy: r.added_by,
      lastSeenAt: r.last_seen_at,
    }));
  }

  async memberRole(groupId: string, email: string): Promise<GroupRole | null> {
    const r = await this.db
      .prepare(
        `SELECT m.role FROM memberships m JOIN users u ON u.id = m.user_id
          WHERE m.group_id = ? AND u.email = ?`,
      )
      .bind(groupId, email.toLowerCase())
      .first<{ role: GroupRole }>();
    return r?.role ?? null;
  }

  async putMember(groupId: string, email: string, role: GroupRole, by: string): Promise<void> {
    const user = await this.ensureUser(email);
    await this.db
      .prepare(
        `INSERT INTO memberships (group_id, user_id, role, added_by, added_at) VALUES (?, ?, ?, ?, ?)
         ON CONFLICT(group_id, user_id) DO UPDATE SET role = excluded.role`,
      )
      .bind(groupId, user.id, role, by, now())
      .run();
  }

  async deleteMember(groupId: string, email: string): Promise<void> {
    const r = await this.db
      .prepare(
        `DELETE FROM memberships
          WHERE group_id = ? AND user_id = (SELECT id FROM users WHERE email = ?)`,
      )
      .bind(groupId, email.toLowerCase())
      .run();
    if (r.meta.changes === 0) throw new NotFound(`${email} is not a member of ${groupId}`);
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

  // --------------------------------------------------------- agent tokens

  async listTokens(groupId: string): Promise<AgentToken[]> {
    const rows = await this.db
      .prepare("SELECT * FROM agent_tokens WHERE group_id = ? ORDER BY created_at")
      .bind(groupId)
      .all<TokenRow>();
    return rows.results.map(toToken);
  }

  async tokenByClientId(clientId: string): Promise<AgentToken | null> {
    const r = await this.db
      .prepare("SELECT * FROM agent_tokens WHERE client_id = ?")
      .bind(clientId)
      .first<TokenRow>();
    return r ? toToken(r) : null;
  }

  async tokenById(id: string): Promise<AgentToken | null> {
    const r = await this.db
      .prepare("SELECT * FROM agent_tokens WHERE id = ?")
      .bind(id)
      .first<TokenRow>();
    return r ? toToken(r) : null;
  }

  async insertToken(t: AgentToken): Promise<void> {
    await this.db
      .prepare(
        `INSERT INTO agent_tokens (id, group_id, name, client_id, created_by, created_at)
         VALUES (?, ?, ?, ?, ?, ?)`,
      )
      .bind(t.id, t.groupId, t.name, t.clientId, t.createdBy, t.createdAt)
      .run();
  }

  async deleteToken(id: string): Promise<void> {
    await this.db.prepare("DELETE FROM agent_tokens WHERE id = ?").bind(id).run();
  }
}

interface TokenRow {
  id: string;
  group_id: string;
  name: string;
  client_id: string;
  created_by: string;
  created_at: string;
}

const toToken = (r: TokenRow): AgentToken => ({
  id: r.id,
  groupId: r.group_id,
  name: r.name,
  clientId: r.client_id,
  createdBy: r.created_by,
  createdAt: r.created_at,
});
