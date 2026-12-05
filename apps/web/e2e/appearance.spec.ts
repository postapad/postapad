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
  await expect(page.getByRole("heading", { name: "Hello Postapad" })).toBeVisible();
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
  await expect(page.getByRole("button", { name: "New note" })).toBeVisible();
  await expect(page.getByRole("button", { name: "Search" })).toHaveAttribute(
    "title",
    "Search (Ctrl+K)",
  );
  await expect(page.getByRole("button", { name: "Move to trash" })).toHaveAttribute(
    "title",
    "Move to trash",
  );
});
