/**
 * Cloud instance API (`@plan-presenter/cloud`): sign-in (passkeys for members,
 * private links for guests), groups, memberships, agent tokens, and who is
 * signed in. The local host has none of this; the UI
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
 * instance-wide and may do everything.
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

export const PersonName = z.string().trim().min(1).max(80);

export const Member = z.object({
  userId: z.string(),
  name: z.string(),
  role: GroupRole,
  addedAt: z.iso.datetime(),
  /** Name of whoever added them. */
  addedBy: z.string(),
  /** Null until they first sign in. */
  lastSeenAt: z.iso.datetime().nullable(),
  /** False until they have registered a passkey. */
  hasPasskey: z.boolean(),
});
export type Member = z.infer<typeof Member>;

/** Anyone on the instance, for adding an existing person to a group. */
export const Person = z.object({ id: z.string(), name: z.string(), isAdmin: z.boolean() });
export type Person = z.infer<typeof Person>;

/**
 * A link that lets one person register a passkey: their first invite, a new
 * device, or a replacement for lost passkeys. Single use; the URL is shown
 * only when it is made.
 */
export const SignInLink = z.object({ url: z.url(), expiresAt: z.iso.datetime() });
export type SignInLink = z.infer<typeof SignInLink>;

/** `POST /api/groups/:id/members`: a new person, who gets a sign-in link. */
export const AddPerson = z.object({ name: PersonName, role: GroupRole });
export type AddPerson = z.infer<typeof AddPerson>;

export const AddedPerson = z.object({ member: Member, link: SignInLink });
export type AddedPerson = z.infer<typeof AddedPerson>;

/** `PUT /api/groups/:id/members/:userId`: add an existing person, or change a role. */
export const PutMember = z.object({ role: GroupRole });
export type PutMember = z.infer<typeof PutMember>;

/** `PATCH /api/users/:id` (admins). */
export const UpdatePerson = z.object({ isAdmin: z.boolean() });
export type UpdatePerson = z.infer<typeof UpdatePerson>;

export const Passkey = z.object({
  id: z.string(),
  label: z.string(),
  createdAt: z.iso.datetime(),
  lastUsedAt: z.iso.datetime().nullable(),
});
export type Passkey = z.infer<typeof Passkey>;

/** A guest commenter: one person, one session, through a private link. */
export const Guest = z.object({
  id: z.string(),
  sessionId: z.string(),
  name: z.string(),
  createdBy: z.string(),
  createdAt: z.iso.datetime(),
  /** Null until they first open the link. */
  lastSeenAt: z.iso.datetime().nullable(),
});
export type Guest = z.infer<typeof Guest>;

export const CreateGuest = z.object({ name: PersonName });
export type CreateGuest = z.infer<typeof CreateGuest>;

/** Returned once, when the link is made. */
export const CreatedGuest = Guest.extend({ url: z.url() });
export type CreatedGuest = z.infer<typeof CreatedGuest>;

export const AgentToken = z.object({
  id: z.string(),
  groupId: GroupId,
  name: z.string(),
  createdBy: z.string(),
  createdAt: z.iso.datetime(),
  lastUsedAt: z.iso.datetime().nullable(),
});
export type AgentToken = z.infer<typeof AgentToken>;

/** Returned once, when the token is made; it is never shown again. */
export const CreatedAgentToken = AgentToken.extend({ token: z.string() });
export type CreatedAgentToken = z.infer<typeof CreatedAgentToken>;

export const CreateAgentToken = z.object({ name: z.string().trim().min(1).max(80) });
export type CreateAgentToken = z.infer<typeof CreateAgentToken>;

/** `GET /api/me`: the signed-in person, guest, or agent. */
export const CloudMe = z.discriminatedUnion("kind", [
  z.object({
    kind: z.literal("user"),
    id: z.string(),
    name: z.string(),
    isAdmin: z.boolean(),
  }),
  z.object({
    kind: z.literal("guest"),
    id: z.string(),
    name: z.string(),
    sessionId: z.string(),
  }),
  z.object({
    kind: z.literal("agent"),
    tokenId: z.string(),
    name: z.string(),
    groupId: GroupId,
  }),
]);
export type CloudMe = z.infer<typeof CloudMe>;

export const UpdateMe = z.object({ name: PersonName });
export type UpdateMe = z.infer<typeof UpdateMe>;

// ------------------------------------------------------------------ sign-in
// WebAuthn options and responses pass through as JSON (SimpleWebAuthn's
// shapes); the server checks them, so they are not re-validated here.

/** `GET /api/auth/status`: whether the instance still needs its first admin. */
export const AuthStatus = z.object({ setupNeeded: z.boolean() });
export type AuthStatus = z.infer<typeof AuthStatus>;

/** Every "options" call returns a challenge id to send back with the response. */
export const Ceremony = z.object({ challengeId: z.string(), options: z.unknown() });
export type Ceremony = z.infer<typeof Ceremony>;

export const SetupOptions = z.object({ token: z.string().min(1), name: PersonName });
export type SetupOptions = z.infer<typeof SetupOptions>;

/** `POST /api/auth/enroll/options`: whose sign-in link this is. */
export const EnrollCeremony = Ceremony.extend({ name: z.string() });
export type EnrollCeremony = z.infer<typeof EnrollCeremony>;

export const LinkToken = z.object({ token: z.string().min(1).max(200) });
export type LinkToken = z.infer<typeof LinkToken>;

export const CeremonyResponse = z.object({
  challengeId: z.string(),
  response: z.record(z.string(), z.unknown()),
  /** What to call a new passkey ("Work laptop"); defaults to the date. */
  label: z.string().trim().min(1).max(60).optional(),
});
export type CeremonyResponse = z.infer<typeof CeremonyResponse>;

export const EnrollResponse = CeremonyResponse.extend({ token: z.string().min(1).max(200) });
export type EnrollResponse = z.infer<typeof EnrollResponse>;

/** `POST /api/auth/guest`: the session a guest link opens. */
export const GuestSignedIn = z.object({ sessionId: z.string(), name: z.string() });
export type GuestSignedIn = z.infer<typeof GuestSignedIn>;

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
