import { defineConfig } from "@playwright/test";

// Electron smoke: one worker, no browser projects (the app under test is Electron's own Chromium).
export default defineConfig({
  testDir: "./e2e",
  workers: 1,
  timeout: 60_000,
  forbidOnly: !!process.env.CI,
  reporter: "list",
});
