import { defineConfig } from "@playwright/test";

/**
 * Full-stack Chromium E2E config targeting the real AutumnFlow Gateway +
 * standalone Chord StudioCore Daemon + SQLite WAL + real stdio Mock ACP agents.
 *
 * Requires `dist/` to be built (`bun run build` before running, or use `bun run test:e2e:web`).
 */
export default defineConfig({
  testDir: "./e2e",
  testMatch: /web-workbench\.spec\.ts/,
  timeout: 60_000,
  retries: 0,
  workers: 1,
  reporter: [["list"]],
  use: {
    trace: "retain-on-failure",
  },
});
