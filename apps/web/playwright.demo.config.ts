import { defineConfig, devices } from "@playwright/test";

// The demo build (apps/web/dist-demo, base /demo/), served by vite preview. Chromium runs every test; WebKit runs the
// ones tagged @webkit (a scene on the top level, and "nothing is kept"). The build is made by the caller
// (npm run build:demo); a fixed port of its own, never reused (other runs use 4173, 4178 and 4179).
const PORT = Number(process.env.DEMO_PORT ?? process.env.E2E_PORT ?? 4182);

export default defineConfig({
  testDir: "./e2e-demo",
  forbidOnly: !!process.env.CI,
  expect: { timeout: 15_000 },
  retries: process.env.CI ? 1 : 0,
  reporter: process.env.CI ? [["github"], ["list"]] : "list",
  use: { baseURL: `http://127.0.0.1:${PORT}` },
  projects: [
    {
      name: "chromium",
      // Two loopback names are two origins (the cross-origin test); Chromium would block one framing the other as a
      // local-network request, which is not what that test is about.
      use: {
        ...devices["Desktop Chrome"],
        launchOptions: {
          args: ["--disable-features=LocalNetworkAccessChecks,BlockInsecurePrivateNetworkRequests"],
        },
      },
    },
    { name: "webkit", grep: /@webkit/, use: { ...devices["Desktop Safari"] } },
  ],
  webServer: {
    command: `npx vite preview --base /demo/ --outDir dist-demo --host 127.0.0.1 --port ${PORT} --strictPort`,
    url: `http://127.0.0.1:${PORT}/demo/`,
    reuseExistingServer: false,
    timeout: 60_000,
  },
});
