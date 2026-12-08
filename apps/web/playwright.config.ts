import { defineConfig, devices } from "@playwright/test";

// Fixed port; reuseExistingServer is off so we never test someone else's server.
const PORT = Number(process.env.E2E_PORT ?? 4173);

export default defineConfig({
  testDir: "./e2e",
  // Needs the real relay; runs from playwright.relay.config.ts.
  testIgnore: /(share-(relay|chaos)|collab-relay-log)\.spec\.ts$/,
  forbidOnly: !!process.env.CI,
  // Full-suite load makes WebKit startup (recovery, storage open) routinely exceed the default 5 s for an
  // assertion to turn true; a slow-but-correct app must not fail, a broken one still does.
  expect: { timeout: 15_000 },
  retries: process.env.CI ? 1 : 0,
  reporter: process.env.CI ? [["github"], ["list"], ["html", { open: "never" }]] : "list",
  use: { baseURL: `http://localhost:${PORT}` },
  projects: [
    { name: "chromium", use: { ...devices["Desktop Chrome"] } },
    { name: "webkit", use: { ...devices["Desktop Safari"] } },
  ],
  webServer: {
    // Pages use http://localhost; the server listens on IPv4 loopback explicitly, because in a container
    // "localhost" also names ::1 and Node code (update.spec's proxy) must reach it at a known address.
    command: `npm run build && npx vite preview --host 127.0.0.1 --port ${PORT} --strictPort`,
    url: `http://127.0.0.1:${PORT}`,
    env: { VITE_E2E: "1" }, // build exposes window.__postapadTest (see src/notes/testHook.ts)
    reuseExistingServer: false,
    timeout: 120_000,
  },
});
