/**
 * Agent tokens are Cloudflare Access service tokens. The Access application
 * lets any valid service token through; the Worker then accepts only tokens
 * registered in D1, each for its one group.
 *
 * `ServiceTokenIssuer` is the seam; `CloudflareAccessTokens` is the real
 * backend (Cloudflare API, account-owned token with Access: Service Tokens Edit).
 */

import type { TokenConfig } from "./config.ts";

export interface IssuedToken {
  id: string;
  clientId: string;
  clientSecret: string;
}

export interface ServiceTokenIssuer {
  create(name: string): Promise<IssuedToken>;
  revoke(id: string): Promise<void>;
}

export class TokenApiError extends Error {
  override name = "TokenApiError";
}

interface CfEnvelope<T> {
  success: boolean;
  errors: { code: number; message: string }[];
  result: T;
}

export class CloudflareAccessTokens implements ServiceTokenIssuer {
  constructor(private cfg: TokenConfig) {}

  private url(suffix = ""): string {
    return `https://api.cloudflare.com/client/v4/accounts/${this.cfg.CF_ACCOUNT_ID}/access/service_tokens${suffix}`;
  }

  private async call<T>(url: string, init: RequestInit): Promise<T> {
    const res = await fetch(url, {
      ...init,
      headers: {
        authorization: `Bearer ${this.cfg.CF_API_TOKEN}`,
        "content-type": "application/json",
      },
    });
    let body: CfEnvelope<T>;
    try {
      body = (await res.json()) as CfEnvelope<T>;
    } catch {
      throw new TokenApiError(`Cloudflare API ${res.status} ${res.statusText} (no JSON body)`);
    }
    if (!res.ok || !body.success)
      throw new TokenApiError(
        `Cloudflare API ${res.status}: ${body.errors?.map((e) => `${e.code} ${e.message}`).join("; ") || res.statusText}`,
      );
    return body.result;
  }

  async create(name: string): Promise<IssuedToken> {
    const r = await this.call<{ id: string; client_id: string; client_secret: string }>(
      this.url(),
      { method: "POST", body: JSON.stringify({ name }) },
    );
    return { id: r.id, clientId: r.client_id, clientSecret: r.client_secret };
  }

  async revoke(id: string): Promise<void> {
    await this.call(this.url(`/${encodeURIComponent(id)}`), { method: "DELETE" });
  }
}
