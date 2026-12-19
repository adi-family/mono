import { cloudflareTest, readD1Migrations } from "@cloudflare/vitest-plugin";
import { defineConfig } from "vitest/config";

export default defineConfig(async () => {
  const migrations = await readD1Migrations("./migrations");
  return {
    plugins: [
      cloudflareTest({
        wrangler: { configPath: "./wrangler.toml" },
        miniflare: {
          bindings: {
            TEST_MIGRATIONS: migrations,
            ROUTER_SECRET: "test-mcp-router-secret",
            ROUTER_URL: "https://mcp.withadi.dev",
            SHARD_COUNT: "8",
            OPENAI_APPS_CHALLENGE: "challenge-token-123",
          },
        },
      }),
    ],
    test: { include: ["test/**/*.test.ts"] },
  };
});
