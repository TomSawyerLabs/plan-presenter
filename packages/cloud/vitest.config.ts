import { join } from "node:path";
import { cloudflareTest, readD1Migrations } from "@cloudflare/vitest-plugin";
import { defineConfig } from "vitest/config";

export default defineConfig(async () => {
  const migrations = await readD1Migrations(join(import.meta.dirname, "migrations"));
  return {
    plugins: [
      cloudflareTest({
        wrangler: { configPath: "./wrangler.jsonc" },
        miniflare: {
          bindings: {
            TEST_MIGRATIONS: migrations,
            // Test instance: tokens are signed by a key the tests generate and
            // serve as this team's certs (see test/access.ts).
            ACCESS_TEAM_DOMAIN: "pp-test.cloudflareaccess.com",
            ACCESS_AUD: "pp-test-audience-0123456789abcdef",
            ADMIN_EMAILS: "admin@example.com",
            CF_ACCOUNT_ID: "0123456789abcdef0123456789abcdef",
            CF_API_TOKEN: "test-api-token-not-a-real-secret",
          },
        },
      }),
    ],
    test: {
      setupFiles: ["./test/setup.ts"],
      maxWorkers: 2,
    },
  };
});
