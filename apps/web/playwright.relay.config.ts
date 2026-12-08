import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { defineConfig, devices } from "@playwright/test";

// End to end against the real native relay (a build with frame logging), Chromium only: WebRTC between two
// headless contexts needs it. Ports never collide with the main config: the web server uses E2E_PORT and the
// relay E2E_RELAY_PORT (default: E2E_PORT + 2000). The relay writes every frame to E2E_RELAY_LOG, which the
// spec reads after the run.
//   npx playwright test -c playwright.relay.config.ts
const PORT = Number(process.env.E2E_PORT ?? 4173);
const RELAY_PORT = Number(process.env.E2E_RELAY_PORT ?? PORT + 2000);
const LOG = join(tmpdir(), `postapad-relay-frames-${RELAY_PORT}.log`);
process.env.E2E_RELAY_PORT = String(RELAY_PORT);
process.env.E2E_RELAY_LOG = LOG;
// The CLI with the chaos proxy, built next to the relay (relay.mjs --with-chaos); share-chaos.spec.ts starts it.
// Resolved from this file, not the working directory, so the run works from the repo root too.
process.env.E2E_CHAOS_BIN = resolve(
  dirname(fileURLToPath(import.meta.url)),
  "../../target/e2e-relay/debug",
  process.platform === "win32" ? "postapad.exe" : "postapad",
);

export default defineConfig({
  testDir: "./e2e",
  testMatch: /(share-(relay|chaos)|collab-relay-log)\.spec\.ts$/,
  forbidOnly: !!process.env.CI,
  expect: { timeout: 15_000 },
  workers: 1,
  retries: 0, // the log is shared by the specs; a retry would see the frames of the failed try
  reporter: process.env.CI ? [["github"], ["list"], ["html", { open: "never" }]] : "list",
  use: { baseURL: `http://localhost:${PORT}` },
  projects: [{ name: "chromium", use: { ...devices["Desktop Chrome"] } }],
  webServer: [
    {
      command: `npm run build && npx vite preview --host 127.0.0.1 --port ${PORT} --strictPort`,
      url: `http://127.0.0.1:${PORT}`,
      env: { VITE_E2E: "1" },
      reuseExistingServer: false,
      timeout: 120_000,
    },
    {
      // Builds the relay and the chaos proxy first (cargo), then serves it on loopback.
      command: `node ../../scripts/e2e/relay.mjs --port ${RELAY_PORT} --log "${LOG}" --with-chaos`,
      url: `http://127.0.0.1:${RELAY_PORT}/healthz`,
      reuseExistingServer: false,
      gracefulShutdown: { signal: "SIGTERM", timeout: 5000 },
      timeout: 600_000,
    },
  ],
});
