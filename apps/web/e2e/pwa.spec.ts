import { expect, test } from "./fixtures";

test("manifest is linked and valid", async ({ page, request }) => {
  await page.goto("/");
  const href = await page.locator('link[rel="manifest"]').getAttribute("href");
  expect(href).toBe("/manifest.webmanifest");
  const res = await request.get(href!);
  expect(res.ok()).toBe(true);
  const m = await res.json();
  expect(m).toMatchObject({
    id: "/",
    scope: "/",
    start_url: "/",
    name: "Postapad",
    display: "standalone",
  });
  expect(m.theme_color).toMatch(/^#[0-9a-f]{6}$/i);
  expect(m.background_color).toMatch(/^#[0-9a-f]{6}$/i);
  const sizes = m.icons.map((i: { sizes: string; purpose: string }) => `${i.sizes}/${i.purpose}`);
  expect(sizes).toEqual(expect.arrayContaining(["192x192/any", "512x512/any", "512x512/maskable"]));
  for (const icon of m.icons) {
    const r = await request.get(icon.src);
    expect(r.ok()).toBe(true);
    expect(r.headers()["content-type"]).toContain("image/png");
  }
});

test("service worker registers, caches the app and the page reloads offline", async ({
  page,
  context,
  browserName,
}) => {
  test.skip(browserName !== "chromium", "offline reload is verified in Chromium");
  await page.goto("/");
  await expect(page.locator(".offline-badge")).toHaveText("Ready offline", { timeout: 20_000 });

  const info = await page.evaluate(async () => {
    const reg = await navigator.serviceWorker.ready;
    return { scope: reg.scope, names: await caches.keys() };
  });
  expect(info.scope).toBe(new URL("/", page.url()).href);
  expect(info.names.length).toBe(1);
  expect(info.names[0]).toMatch(/^postapad-[0-9a-f]{16}$/);

  // The worker controls the page after claim(); reload once so requests flow through it.
  await page.reload();
  await expect(page.getByRole("heading", { name: "Welcome to Postapad" })).toBeVisible();
  await context.setOffline(true);
  await page.reload();
  await expect(page.getByRole("heading", { name: "Welcome to Postapad" })).toBeVisible();
  await expect(page.locator("html")).toHaveAttribute("data-theme", "system");
  await context.setOffline(false);
});

test("persistent storage is requested once, at the first note save", async ({ page }) => {
  await page.addInitScript(() => {
    const w = window as unknown as { __persistCalls: number };
    w.__persistCalls = 0;
    // On the prototype: WebKit may hand out a fresh wrapper for navigator.storage, dropping own properties.
    if (typeof StorageManager !== "undefined") {
      StorageManager.prototype.persisted = async () => false;
      StorageManager.prototype.persist = async () => {
        w.__persistCalls++;
        return true;
      };
    }
  });
  await page.goto("/");
  const calls = () =>
    page.evaluate(() => (window as unknown as { __persistCalls: number }).__persistCalls);
  await page.waitForTimeout(300);
  expect(await calls()).toBe(0); // nothing saved yet
  await page.getByTestId("new-note").click();
  const cm = page.locator(".editor-host .cm-content");
  await expect(cm).toHaveAttribute("contenteditable", "true");
  await cm.click();
  await page.keyboard.type("hello", { delay: 30 });
  await expect.poll(calls).toBe(1);
  await page.reload();
  expect(
    await page.evaluate(() => (window as unknown as { __persistCalls: number }).__persistCalls),
  ).toBe(0);
});
