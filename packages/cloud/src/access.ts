/**
 * Cloudflare Access JWT verification.
 *
 * Access sits in front of the whole hostname and adds `Cf-Access-Jwt-Assertion`
 * to every request it lets through. The Worker still verifies that token
 * itself (signature against the team's published keys, issuer, audience,
 * expiry), so a request that reaches the Worker any other way gets nothing.
 */

import { createRemoteJWKSet, jwtVerify, type JWTPayload } from "jose";
import type { AccessConfig } from "./config.ts";

/** Who Access says is calling: a person (email) or a service token (common_name). */
export type AccessPrincipal =
  | { kind: "user"; email: string }
  | { kind: "service"; clientId: string };

export class Unauthenticated extends Error {
  override name = "Unauthenticated";
}

// One key set per team, kept for the isolate's lifetime; jose caches the
// fetched keys and refetches when it sees an unknown key id.
const keySets = new Map<string, ReturnType<typeof createRemoteJWKSet>>();

function keySet(teamDomain: string) {
  let ks = keySets.get(teamDomain);
  if (!ks) {
    ks = createRemoteJWKSet(new URL(`https://${teamDomain}/cdn-cgi/access/certs`));
    keySets.set(teamDomain, ks);
  }
  return ks;
}

interface AccessClaims extends JWTPayload {
  email?: string;
  common_name?: string;
}

export async function verifyAccess(req: Request, cfg: AccessConfig): Promise<AccessPrincipal> {
  const token = req.headers.get("cf-access-jwt-assertion");
  if (!token) throw new Unauthenticated("no Cloudflare Access token on this request");
  let payload: AccessClaims;
  try {
    ({ payload } = await jwtVerify<AccessClaims>(token, keySet(cfg.ACCESS_TEAM_DOMAIN), {
      issuer: `https://${cfg.ACCESS_TEAM_DOMAIN}`,
      audience: cfg.ACCESS_AUD,
      algorithms: ["RS256"],
    }));
  } catch (err) {
    throw new Unauthenticated(`invalid Cloudflare Access token: ${(err as Error).message}`);
  }
  if (payload.email) return { kind: "user", email: payload.email.toLowerCase() };
  if (payload.common_name) return { kind: "service", clientId: payload.common_name };
  throw new Unauthenticated("Access token names neither a user nor a service token");
}
