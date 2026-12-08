/**
 * Test plumbing: a stand-in for Cloudflare Access (a signing key whose public
 * half is served as the team's certs), a fake Cloudflare API for service
 * tokens, and `as(who).fetch(...)` to call the Worker as a person or agent.
 */

import { env, exports } from "cloudflare:workers";
import { http, HttpResponse } from "msw";
import { SignJWT, exportJWK, generateKeyPair, type CryptoKey } from "jose";
import { network } from "./network.ts";

const TEAM = env.ACCESS_TEAM_DOMAIN;
const KID = "pp-test-key";
let privateKey: CryptoKey | null = null;
let jwk: Record<string, unknown> | null = null;

/** Serve the test key as the Access team's certs, and fake the token API. */
export async function installAccess(): Promise<void> {
  if (!privateKey) {
    const pair = await generateKeyPair("RS256", { extractable: true });
    privateKey = pair.privateKey;
    jwk = { ...(await exportJWK(pair.publicKey)), kid: KID, alg: "RS256", use: "sig" };
  }
  let n = 0;
  network.use(
    http.get(`https://${TEAM}/cdn-cgi/access/certs`, () => HttpResponse.json({ keys: [jwk] })),
    http.post(
      `https://api.cloudflare.com/client/v4/accounts/${env.CF_ACCOUNT_ID}/access/service_tokens`,
      async ({ request }) => {
        if (request.headers.get("authorization") !== `Bearer ${env.CF_API_TOKEN}`)
          return HttpResponse.json(
            { success: false, errors: [{ code: 10000, message: "auth" }] },
            { status: 403 },
          );
        n++;
        return HttpResponse.json({
          success: true,
          errors: [],
          result: { id: `st-${n}`, client_id: `client-${n}.access`, client_secret: `secret-${n}` },
        });
      },
    ),
    http.delete(
      `https://api.cloudflare.com/client/v4/accounts/${env.CF_ACCOUNT_ID}/access/service_tokens/:id`,
      () => HttpResponse.json({ success: true, errors: [], result: {} }),
    ),
  );
}

export type Who = { email: string } | { serviceToken: string } | null;

export async function sign(
  claims: Record<string, unknown>,
  opts: { audience?: string } = {},
): Promise<string> {
  if (!privateKey) throw new Error("installAccess() first");
  return new SignJWT(claims)
    .setProtectedHeader({ alg: "RS256", kid: KID })
    .setIssuer(`https://${TEAM}`)
    .setAudience(opts.audience ?? env.ACCESS_AUD)
    .setIssuedAt()
    .setExpirationTime("5m")
    .sign(privateKey);
}

export async function tokenFor(who: Who): Promise<string | null> {
  if (who === null) return null;
  return "email" in who
    ? sign({ email: who.email, sub: "u" })
    : sign({ common_name: who.serviceToken, sub: "" });
}

export interface CallInit {
  method?: string;
  json?: unknown;
  body?: BodyInit;
  headers?: Record<string, string>;
}

/** Calls the Worker as someone. JSON bodies are encoded for you. */
export class Caller {
  constructor(private who: Who) {}

  async fetch(path: string, init: CallInit = {}): Promise<Response> {
    const headers = new Headers(init.headers);
    const token = await tokenFor(this.who);
    if (token) headers.set("cf-access-jwt-assertion", token);
    let body = init.body;
    if (init.json !== undefined) {
      headers.set("content-type", "application/json");
      body = JSON.stringify(init.json);
    }
    return exports.default.fetch(`https://plans.test${path}`, {
      method: init.method ?? "GET",
      headers,
      body,
    });
  }

  /** The parsed JSON body; throws with the response text unless the status is `expect`. */
  async json<T = unknown>(path: string, init: CallInit = {}, expect = 200): Promise<T> {
    const res = await this.fetch(path, init);
    const text = await res.text();
    if (res.status !== expect)
      throw new Error(
        `${init.method ?? "GET"} ${path}: expected ${expect}, got ${res.status}: ${text}`,
      );
    return JSON.parse(text) as T;
  }
}

export const as = (who: Who): Caller => new Caller(who);

export const admin = as({ email: "admin@example.com" });
