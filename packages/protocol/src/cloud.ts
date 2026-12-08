/**
 * Cloud instance API (`@plan-presenter/cloud`): groups, memberships, agent
 * tokens, and who is signed in. The local host has none of this; the UI
 * learns which one it talks to from `/api/health` (`mode`).
 */

import { z } from "zod";
import { CreateSession } from "./schemas.ts";

/** Group ids are URL-safe slugs, like session ids. */
export const GroupId = z.string().regex(/^[a-z0-9][a-z0-9_-]{0,63}$/);
export type GroupId = z.infer<typeof GroupId>;

/**
 * A member's role in one group. Contributors are the trusted role: they
 * manage sessions and pages, resolve anyone's feedback, add reviewers, and
 * mint agent tokens. Reviewers read and leave feedback. Admins are
 * instance-wide (configured, not stored) and may do everything.
 */
export const GroupRole = z.enum(["contributor", "reviewer"]);
export type GroupRole = z.infer<typeof GroupRole>;

/** What a request may do in a group: a member role, or admin. */
export const EffectiveRole = z.enum(["admin", "contributor", "reviewer"]);
export type EffectiveRole = z.infer<typeof EffectiveRole>;

export const Group = z.object({
  id: GroupId,
  name: z.string().min(1),
  description: z.string(),
  createdAt: z.iso.datetime(),
  /** The caller's role in this group. */
  role: EffectiveRole,
  sessionCount: z.number().int(),
});
export type Group = z.infer<typeof Group>;

export const CreateGroup = z.object({
  id: GroupId,
  name: z.string().trim().min(1).max(120),
  description: z.string().max(2000).default(""),
});
export type CreateGroup = z.infer<typeof CreateGroup>;

export const UpdateGroup = z.object({
  name: z.string().trim().min(1).max(120).optional(),
  description: z.string().max(2000).optional(),
});
export type UpdateGroup = z.infer<typeof UpdateGroup>;

export const Member = z.object({
  userId: z.string(),
  email: z.email(),
  name: z.string().nullable(),
  role: GroupRole,
  addedAt: z.iso.datetime(),
  /** Email of whoever added them. */
  addedBy: z.string(),
  /** Null until they first sign in. */
  lastSeenAt: z.iso.datetime().nullable(),
});
export type Member = z.infer<typeof Member>;

/** Body of `PUT /api/groups/:id/members/:email`. */
export const PutMember = z.object({ role: GroupRole });
export type PutMember = z.infer<typeof PutMember>;

export const AgentToken = z.object({
  id: z.string(),
  groupId: GroupId,
  name: z.string(),
  /** Cloudflare Access service token Client ID (`CF-Access-Client-Id`). */
  clientId: z.string(),
  createdBy: z.string(),
  createdAt: z.iso.datetime(),
});
export type AgentToken = z.infer<typeof AgentToken>;

/** Returned once, when the token is minted; the secret is never shown again. */
export const CreatedAgentToken = AgentToken.extend({ clientSecret: z.string() });
export type CreatedAgentToken = z.infer<typeof CreatedAgentToken>;

export const CreateAgentToken = z.object({ name: z.string().trim().min(1).max(80) });
export type CreateAgentToken = z.infer<typeof CreateAgentToken>;

/** `GET /api/me`: the signed-in person (agents get their token's group). */
export const CloudMe = z.discriminatedUnion("kind", [
  z.object({
    kind: z.literal("user"),
    id: z.string(),
    email: z.email(),
    name: z.string().nullable(),
    isAdmin: z.boolean(),
  }),
  z.object({
    kind: z.literal("agent"),
    tokenId: z.string(),
    name: z.string(),
    groupId: GroupId,
  }),
]);
export type CloudMe = z.infer<typeof CloudMe>;

export const UpdateMe = z.object({ name: z.string().trim().min(1).max(80) });
export type UpdateMe = z.infer<typeof UpdateMe>;

/** `POST /api/sessions` on a cloud instance: which group it belongs to. */
export const CreateCloudSession = CreateSession.extend({
  /** Required for people; an agent token's group is used when absent. */
  group: GroupId.optional(),
});
export type CreateCloudSession = z.infer<typeof CreateCloudSession>;

/** `GET /api/health`. */
export const Health = z.object({
  ok: z.boolean(),
  version: z.string(),
  /** `cloud` turns on groups, sign-in, and per-session sockets in the UI. */
  mode: z.enum(["local", "cloud"]).default("local"),
});
export type Health = z.infer<typeof Health>;
