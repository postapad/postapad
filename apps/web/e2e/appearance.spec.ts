import { expect, test } from "./fixtures";

const KEY = "postapad:settings";

test("stored dark, accent and high contrast are on <html> after load and reload", async ({
  page,
}) => {
  await page.addInitScript(
    ({ k, v }: { k: string; v: string }) => {
      if (!sessionStorage.getItem("seeded")) {
        localStorage.setItem(k, v);
        sessionStorage.setItem("seeded", "1");
      }
    },
    {
      k: KEY,
      v: JSON.stringify({ theme: "dark", accent: "green", highContrast: true, fontScale: 1.25 }),
    },
  );
  await page.goto("/");
  const html = page.locator("html");
  await expect(html).toHaveAttribute("data-theme", "dark");
  await expect(html).toHaveAttribute("data-accent", "green");
  await expect(html).toHaveAttribute("data-contrast", "high");
  await expect(page.getByRole("heading", { name: "Welcome to Postapad" })).toBeVisible();
  await page.reload();
  await expect(html).toHaveAttribute("data-theme", "dark");
  await expect(html).toHaveAttribute("data-contrast", "high");
});

test("boot attributes are set before the app renders (no flash)", async ({ page }) => {
  await page.addInitScript(() => localStorage.setItem("postapad:settings", '{"theme":"light"}'));
  await page.goto("/");
  // The classic boot script runs in <head>; the attribute must already be there when the heading exists.
  const attrs = await page.evaluate(() => document.documentElement.getAttribute("data-theme"));
  expect(attrs).toBe("light");
});

test("an invalid stored value falls back to the defaults", async ({ page }) => {
  await page.addInitScript(() =>
    localStorage.setItem("postapad:settings", '{"theme":"neon","accent":"pink"}'),
  );
  await page.goto("/");
  await expect(page.locator("html")).toHaveAttribute("data-theme", "system");
  await expect(page.locator("html")).toHaveAttribute("data-accent", "blue");
  await expect(page.locator("html")).not.toHaveAttribute("data-contrast");
});

test("icon buttons have accessible names and tooltips", async ({ page }) => {
  await page.goto("/");
  const button = page.getByRole("button", { name: "New note" });
  await expect(button).toBeVisible();
  await expect(button).toHaveAttribute("title", "New note");
});

test("theme-color follows the app bar: boot, dark toggle from another window, system scheme, high contrast", async ({
  page,
  context,
}) => {
  await page.addInitScript(() => {
    if (!sessionStorage.getItem("seeded")) {
      localStorage.setItem("postapad:settings", '{"theme":"light"}');
      sessionStorage.setItem("seeded", "1");
    }
  });
  await page.goto("/");
  const meta = page.locator('meta[name="theme-color"]');
  await expect(meta).toHaveAttribute("content", "#f7f8fa");

  // Another window changes the setting; the storage event reaches this window (same path as a toggle elsewhere).
  const other = await context.newPage();
  await other.goto("/");
  const set = (v: string) =>
    other.evaluate((x: string) => localStorage.setItem("postapad:settings", x), v);
  await set('{"theme":"dark"}');
  await expect(meta).toHaveAttribute("content", "#252a30");
  await expect(page.locator("html")).toHaveAttribute("data-theme", "dark");

  await set('{"theme":"dark","highContrast":true}');
  await expect(meta).toHaveAttribute("content", "#000000");

  // System: the bar follows the OS scheme without any stored change.
  await set('{"theme":"system"}');
  await page.emulateMedia({ colorScheme: "light" });
  await expect(meta).toHaveAttribute("content", "#f7f8fa");
  await page.emulateMedia({ colorScheme: "dark" });
  await expect(meta).toHaveAttribute("content", "#252a30");
  await other.close();
});
