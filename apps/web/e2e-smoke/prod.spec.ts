import { expect, test } from "../e2e/fixtures";

// Run against the production dist: any CSP violation, console error or page error fails the test (fixtures).

test("production build boots and shows the welcome heading", async ({ page }) => {
  await page.goto("/");
  await expect(page.getByRole("heading", { name: "Welcome to Postapad" })).toBeVisible();
});

test("production build carries no test hook", async ({ page }) => {
  await page.goto("/");
  const hook = await page.evaluate(
    () => (window as unknown as { __postapadTest?: unknown }).__postapadTest,
  );
  expect(hook).toBeUndefined();
});

test("CSP meta and manifest are present", async ({ page, request }) => {
  await page.goto("/");
  const csp = await page
    .locator('meta[http-equiv="Content-Security-Policy"]')
    .first() // the build-time policy; a second one (frames off) is added at startup
    .getAttribute("content");
  expect(csp).toContain("default-src 'self'");
  const res = await request.get(
    (await page.locator('link[rel="manifest"]').getAttribute("href")) ?? "/manifest.webmanifest",
  );
  expect(res.ok()).toBe(true);
  expect((await res.json()).name).toBe("Postapad");
});

test("service worker registers and the app becomes ready offline", async ({ page }) => {
  await page.goto("/");
  await expect(page.locator(".offline-badge")).toHaveText("Ready offline", { timeout: 20_000 });
  const scope = await page.evaluate(async () => (await navigator.serviceWorker.ready).scope);
  expect(scope).toBe(new URL("/", page.url()).href);
});
