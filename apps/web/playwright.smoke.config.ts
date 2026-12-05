import { defineConfig, devices } from "@playwright/test";

// Smoke run against an already built production dist (no build here, no VITE_E2E): proves the bytes that
// get deployed boot clean. Fixed port, never reused (4173/4178 belong to the E2E and contrast runs).
const PORT = Number(process.env.SMOKE_PORT ?? 4179);

export default defineConfig({
  testDir: "./e2e-smoke",
  forbidOnly: !!process.env.CI,
  retries: process.env.CI ? 1 : 0,
  reporter: process.env.CI ? [["github"], ["list"]] : "list",
  use: { baseURL: `http://localhost:${PORT}` },
  projects: [{ name: "chromium", use: { ...devices["Desktop Chrome"] } }],
  webServer: {
    command: `npx vite preview --port ${PORT} --strictPort`,
    url: `http://localhost:${PORT}`,
    reuseExistingServer: false,
    timeout: 60_000,
  },
});
