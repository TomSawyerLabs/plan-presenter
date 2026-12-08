/**
 * Instance configuration from Worker secrets. Required values fail loudly on
 * the first request that needs them; nothing falls back silently.
 */

import { z } from "zod";

const SetupConfig = z.object({
  // Proves the person at /setup is the one who deployed this instance.
  SETUP_TOKEN: z.string().min(24, "SETUP_TOKEN secret must be at least 24 characters"),
});
export type SetupConfig = z.infer<typeof SetupConfig>;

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

export const setupConfig = (env: Env): SetupConfig => parse(SetupConfig, env);
