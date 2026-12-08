/**
 * Signing in, without Cloudflare Access: members use passkeys (WebAuthn, via
 * SimpleWebAuthn), guests a private per-session link. Nothing is emailed and
 * nobody can sign up: every person starts from a sign-in link made by an
 * admin or contributor, except the first admin, who proves they deployed the
 * instance with the `SETUP_TOKEN` secret.
 *
 * Each ceremony is two calls: `…/options` stores a single-use challenge and
 * returns it with an id; `…/verify` (or the add-passkey POST) takes it back
 * with the authenticator's response. Success sets the session cookie.
 */

import {
  generateAuthenticationOptions,
  generateRegistrationOptions,
  verifyAuthenticationResponse,
  verifyRegistrationResponse,
  type AuthenticationResponseJSON,
  type RegistrationResponseJSON,
} from "@simplewebauthn/server";
import { Conflict, Forbidden, NotFound } from "@plan-presenter/host/core";
import { Hono, type Context } from "hono";
import {
  CeremonyResponse,
  EnrollResponse,
  LinkToken,
  SetupOptions,
  type AuthStatus,
  type Ceremony,
  type EnrollCeremony,
  type GuestSignedIn,
} from "@plan-presenter/protocol";
import { setupConfig } from "./config.ts";
import { Db, SESSION_TTL_MS, type NewPasskey, type User } from "./db.ts";
import {
  SESSION_COOKIE,
  Unauthenticated,
  checkOrigin,
  clearedSessionCookie,
  cookieValue,
  sessionCookie,
} from "./identity.ts";
import { base64url, newSecret, sameSecret } from "./secrets.ts";

const RP_NAME = "plan-presenter";

export class TooManyRequests extends Error {
  override name = "TooManyRequests";
}

/** The relying party is whatever hostname served the request: only the custom domain can. */
function rp(req: Request): { rpID: string; origin: string } {
  const url = new URL(req.url);
  return { rpID: url.hostname, origin: url.origin };
}

function fromBase64url(s: string): Uint8Array<ArrayBuffer> {
  const b = atob(s.replace(/-/g, "+").replace(/_/g, "/"));
  const out = new Uint8Array(b.length);
  for (let i = 0; i < b.length; i++) out[i] = b.charCodeAt(i);
  return out;
}

const defaultLabel = () => `Passkey added ${new Date().toISOString().slice(0, 10)}`;

/** Registration options for `user` (or a not-yet-created first admin). */
export async function registrationOptions(
  db: Db,
  req: Request,
  purpose: "setup" | "enroll" | "add-passkey",
  person: { id: string; name: string },
  subject: string,
): Promise<Ceremony> {
  const { rpID } = rp(req);
  const existing = purpose === "setup" ? [] : await db.passkeyIdsOf(person.id);
  const options = await generateRegistrationOptions({
    rpName: RP_NAME,
    rpID,
    userName: person.name,
    userDisplayName: person.name,
    // Copied into a plain ArrayBuffer-backed array, which the library's types require.
    userID: new Uint8Array(new TextEncoder().encode(person.id)),
    attestationType: "none",
    excludeCredentials: existing,
    // Discoverable, so signing in needs no username; verified (PIN, biometric),
    // since the passkey is the only factor.
    authenticatorSelection: { residentKey: "required", userVerification: "required" },
  });
  const challengeId = await db.saveChallenge(purpose, options.challenge, subject);
  return { challengeId, options };
}

/** Check a registration; returns the passkey to store for `userId`. */
export async function verifyRegistration(
  req: Request,
  challenge: string,
  body: CeremonyResponse,
  userId: string,
): Promise<NewPasskey> {
  const { rpID, origin } = rp(req);
  let verified;
  try {
    verified = await verifyRegistrationResponse({
      response: body.response as unknown as RegistrationResponseJSON,
      expectedChallenge: challenge,
      expectedOrigin: origin,
      expectedRPID: rpID,
      requireUserVerification: true,
    });
  } catch (err) {
    throw new Forbidden(`passkey not accepted: ${(err as Error).message}`);
  }
  if (!verified.verified) throw new Forbidden("passkey not accepted");
  const { credential } = verified.registrationInfo;
  return {
    id: credential.id,
    userId,
    publicKey: base64url(credential.publicKey),
    counter: credential.counter,
    transports: credential.transports ?? [],
    label: body.label ?? defaultLabel(),
  };
}

type AuthEnv = { Bindings: Env; Variables: { db: Db } };

export function authRoutes(): Hono<AuthEnv> {
  const app = new Hono<AuthEnv>();

  app.use("*", async (c, next) => {
    c.set("db", new Db(c.env.DB));
    if (c.req.method !== "GET") {
      checkOrigin(c.req.raw);
      const key = c.req.header("cf-connecting-ip") ?? "unknown";
      const { success } = await c.env.AUTH_LIMIT.limit({ key });
      if (!success) throw new TooManyRequests("too many sign-in attempts; wait a minute");
    }
    await next();
  });

  /** Start a signed-in browser session and return `body` with its cookie. */
  const signIn = async (
    c: Context<AuthEnv>,
    who: { userId: string } | { guestId: string },
    body: unknown,
  ) => {
    const token = newSecret();
    await c.var.db.startSession(who, token);
    c.header("set-cookie", sessionCookie(token, SESSION_TTL_MS));
    return c.json(body);
  };

  app.get("/status", async (c) =>
    c.json({ setupNeeded: !(await c.var.db.adminExists()) } satisfies AuthStatus),
  );

  // ------------------------------------------------------- first admin
  const requireSetupOpen = async (db: Db) => {
    if (await db.adminExists()) throw new Conflict("this instance is already set up; sign in");
  };

  app.post("/setup/options", async (c) => {
    const { token, name } = SetupOptions.parse(await c.req.json());
    if (!(await sameSecret(token, setupConfig(c.env).SETUP_TOKEN)))
      throw new Forbidden("wrong setup token");
    await requireSetupOpen(c.var.db);
    // The admin's id is fixed now so the passkey's user handle matches it.
    const pending = { id: `u_${crypto.randomUUID().replace(/-/g, "").slice(0, 16)}`, name };
    return c.json(
      await registrationOptions(c.var.db, c.req.raw, "setup", pending, JSON.stringify(pending)),
    );
  });

  app.post("/setup/verify", async (c) => {
    const body = CeremonyResponse.parse(await c.req.json());
    const ch = await c.var.db.takeChallenge(body.challengeId, "setup");
    if (!ch?.subject) throw new Forbidden("setup expired; start again");
    await requireSetupOpen(c.var.db);
    const pending = JSON.parse(ch.subject) as { id: string; name: string };
    // Verify first, then create the admin and the passkey together: a failed
    // attempt must not leave a passkey-less admin that closes setup.
    const passkey = await verifyRegistration(c.req.raw, ch.challenge, body, pending.id);
    const user = await c.var.db.createUserWithPasskey(
      { id: pending.id, name: pending.name, isAdmin: true, createdBy: "setup" },
      passkey,
    );
    return signIn(c, { userId: user.id }, { id: user.id, name: user.name });
  });

  // --------------------------------------------------- sign-in links
  const linkUser = async (db: Db, token: string): Promise<User> => {
    const user = await db.signInLinkUser(token);
    if (!user) throw new NotFound("this sign-in link has expired or was already used");
    return user;
  };

  app.post("/enroll/options", async (c) => {
    const { token } = LinkToken.parse(await c.req.json());
    const user = await linkUser(c.var.db, token);
    const ceremony = await registrationOptions(c.var.db, c.req.raw, "enroll", user, user.id);
    return c.json({ ...ceremony, name: user.name } satisfies EnrollCeremony);
  });

  app.post("/enroll/verify", async (c) => {
    const body = EnrollResponse.parse(await c.req.json());
    const ch = await c.var.db.takeChallenge(body.challengeId, "enroll");
    if (!ch?.subject) throw new Forbidden("that took too long; open the link again");
    const user = await linkUser(c.var.db, body.token);
    if (user.id !== ch.subject) throw new Forbidden("challenge was for someone else");
    const passkey = await verifyRegistration(c.req.raw, ch.challenge, body, user.id);
    if (!(await c.var.db.consumeSignInLink(body.token, user.id)))
      throw new Conflict("this sign-in link was used at the same moment; ask for a new one");
    await c.var.db.addPasskey(passkey);
    return signIn(c, { userId: user.id }, { id: user.id, name: user.name });
  });

  // ------------------------------------------------------------ sign in
  app.post("/sign-in/options", async (c) => {
    const { rpID } = rp(c.req.raw);
    const options = await generateAuthenticationOptions({ rpID, userVerification: "required" });
    const challengeId = await c.var.db.saveChallenge("sign-in", options.challenge, null);
    return c.json({ challengeId, options } satisfies Ceremony);
  });

  app.post("/sign-in/verify", async (c) => {
    const body = CeremonyResponse.parse(await c.req.json());
    const ch = await c.var.db.takeChallenge(body.challengeId, "sign-in");
    if (!ch) throw new Unauthenticated("that took too long; try again");
    const response = body.response as unknown as AuthenticationResponseJSON;
    const passkey = await c.var.db.passkey(String(response.id));
    if (!passkey) throw new Unauthenticated("this passkey isn't registered here");
    const { rpID, origin } = rp(c.req.raw);
    let result;
    try {
      result = await verifyAuthenticationResponse({
        response,
        expectedChallenge: ch.challenge,
        expectedOrigin: origin,
        expectedRPID: rpID,
        credential: {
          id: passkey.id,
          publicKey: fromBase64url(passkey.publicKey),
          counter: passkey.counter,
          transports: passkey.transports,
        },
        requireUserVerification: true,
      });
    } catch (err) {
      throw new Unauthenticated(`passkey not accepted: ${(err as Error).message}`);
    }
    if (!result.verified) throw new Unauthenticated("passkey not accepted");
    await c.var.db.passkeyUsed(passkey.id, result.authenticationInfo.newCounter);
    const user = await c.var.db.userById(passkey.userId);
    if (!user) throw new Unauthenticated("this passkey's person no longer exists");
    return signIn(c, { userId: user.id }, { id: user.id, name: user.name });
  });

  app.post("/sign-out", async (c) => {
    const token = cookieValue(c.req.raw, SESSION_COOKIE);
    if (token) await c.var.db.endSession(token);
    c.header("set-cookie", clearedSessionCookie);
    return c.json({ ok: true });
  });

  // --------------------------------------------------------- guest links
  app.post("/guest", async (c) => {
    const { token } = LinkToken.parse(await c.req.json());
    const guest = await c.var.db.guestByToken(token);
    if (!guest) throw new NotFound("this link was revoked or never existed");
    return signIn(c, { guestId: guest.id }, {
      sessionId: guest.sessionId,
      name: guest.name,
    } satisfies GuestSignedIn);
  });

  return app;
}
