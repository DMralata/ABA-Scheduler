import { defineConfig } from "vitest/config";
import { resolve } from "path";

// Integration tests: the app's real server actions and API routes running
// against a throwaway in-memory Postgres (PGlite), started fresh per run.
// Nothing here touches a real database.
//
//   npm run test:realtime
//
// Tests share one database connection, so files run one at a time.
export default defineConfig({
  test: {
    globals: true,
    environment: "node",
    include: ["tests/integration/**/*.test.ts"],
    globalSetup: ["tests/integration/setup/globalSetup.ts"],
    setupFiles: ["tests/integration/setup/mocks.ts"],
    fileParallelism: false,
    pool: "forks",
    testTimeout: 120_000,
    hookTimeout: 120_000,
  },
  resolve: {
    alias: {
      "@": resolve(__dirname, "./src"),
    },
  },
});
