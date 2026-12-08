/**
 * Instance configuration from Worker vars and secrets. Required values fail
 * loudly on the first request that needs them; nothing falls back silently.
 */

import { z } from "zod";

const AccessConfig = z.object({
  ACCESS_TEAM_DOMAIN: z
    .string()
    .regex(
      /^[a-z0-9-]+\.cloudflareaccess\.com$/,
      "ACCESS_TEAM_DOMAIN must be <team>.cloudflareaccess.com",
    ),
  ACCESS_AUD: z.string().min(16, "ACCESS_AUD must be the Access application's AUD tag"),
  ADMIN_EMAILS: z
    .string()
    .min(3, "ADMIN_EMAILS must list at least one admin email")
    .transform((s) =>
      s
        .split(",")
        .map((e) => e.trim().toLowerCase())
        .filter(Boolean),
    ),
});
export type AccessConfig = z.infer<typeof AccessConfig>;

const TokenConfig = z.object({
  CF_ACCOUNT_ID: z.string().regex(/^[0-9a-f]{32}$/, "CF_ACCOUNT_ID must be the 32-hex account id"),
  CF_API_TOKEN: z.string().min(20, "CF_API_TOKEN secret is not set"),
});
export type TokenConfig = z.infer<typeof TokenConfig>;

export class ConfigError extends Error {
  override name = "ConfigError";
}

function parse<T extends z.ZodType>(schema: T, env: unknown): z.infer<T> {
  const r = schema.safeParse(env);
  if (!r.success)
    throw new ConfigError(
      `instance misconfigured: ${r.error.issues.map((i) => `${String(i.path[0])}: ${i.message}`).join("; ")}`,
    );
  return r.data;
}

export const accessConfig = (env: Env): AccessConfig => parse(AccessConfig, env);
export const tokenConfig = (env: Env): TokenConfig => parse(TokenConfig, env);
