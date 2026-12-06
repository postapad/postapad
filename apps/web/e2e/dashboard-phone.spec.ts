import type { Page } from "@playwright/test";
import { expect, stampsOff, test } from "./fixtures";

// Phone layout of the notes dashboard at 390x844 and 320 wide: card list, drawer menu, popups inside the
// viewport, one visible title.

type Hook = { setBody(id: string, body: string): Promise<void>; ids(): string[] };
const hook = <T>(page: Page, fn: (h: Hook, a: string[]) => Promise<T> | T, args: string[] = []) =>
  page.evaluate(
    ([src, a]) =>
      new Function("h", "a", `return (${src})(h, a)`)(
        (globalThis as unknown as { __postapadTest: Hook }).__postapadTest,
        a,
      ) as Promise<T>,
    [fn.toString(), args] as [string, string[]],
  );

for (const size of [
  { width: 390, height: 844 },
  { width: 320, height: 640 },
]) {
  test.describe(`${size.width} px`, () => {
    test.use({ viewport: size });

    test.beforeEach(async ({ page }) => {
      await stampsOff(page);
      await page.addInitScript(() => {
        (window as unknown as { __postapadE2E: boolean }).__postapadE2E = true;
      });
      await page.goto("/");
      await page.waitForFunction(() => "__postapadTest" in globalThis);
    });

    test("card list, drawer menu, popups and a single title", async ({ page }) => {
      await page.getByTestId("new-note").click();
      await expect(page.getByTestId("note-row")).toHaveCount(1);
      const id = (await hook(page, (h) => h.ids()))[0]!;
      await hook(page, (h, a) => h.setBody(a[0]!, a[1]!), [id, "Phone note\nbody\n"]);

      // The notes sidebar is an overlay at phone width: put it away, then open the dashboard.
      if (await page.getByTestId("sidebar").isVisible())
        await page.getByTestId("sidebar-toggle").click();
      const tab = page.getByTestId("open-dashboard");
      if (await tab.isVisible()) await tab.click();
      else {
        await page.getByTestId("viewbar-more").click();
        await page.locator(".viewbar-menu [role=menuitem]", { hasText: "Dashboard" }).click();
      }
      const dash = page.getByTestId("dashboard");
      await expect(dash).toBeVisible();
      await expect(dash).toHaveAttribute("data-compact", "true");
      await expect(page.getByTestId("dash-cards")).toBeVisible();
      await expect(page.getByTestId("dash-card").first()).toBeVisible();
      await expect(page.getByRole("table")).toHaveCount(0);

      // One visible title.
      await expect(page.getByRole("heading", { name: "Dashboard", level: 3 })).toBeVisible();
      await expect(page.getByTestId("views-title")).toBeHidden();

      // No horizontal page scroll.
      expect(
        await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth),
      ).toBe(true);

      // Sidebar is behind the hamburger button.
      await page.getByTestId("dash-menu").click();
      const side = page.locator(".dash-sidebar");
      await expect(side).toHaveAttribute("data-open", "true");
      const sb = (await side.boundingBox())!;
      expect(sb.x).toBeGreaterThanOrEqual(0);
      expect(sb.x + sb.width).toBeLessThanOrEqual(size.width);
      await page.keyboard.press("Escape");
      await expect(side).toHaveAttribute("data-open", "false");

      // Escape right after opening, without waiting for focus: closes the drawer only, the pane stays.
      await page.getByTestId("dash-menu").click();
      await page.keyboard.press("Escape");
      await expect(side).toHaveAttribute("data-open", "false");
      await expect(page.getByTestId("dashboard")).toBeVisible();

      // Sort / label / group popups stay inside the viewport.
      const toolbar = page.locator(".dash-toolbar");
      const buttons = toolbar.locator(".dash-split-btn");
      const n = await buttons.count();
      expect(n).toBeGreaterThan(0);
      for (let i = 0; i < n; i++) {
        await buttons.nth(i).click();
        const menu = page.locator(".dash-menu");
        await expect(menu).toBeVisible();
        const b = (await menu.boundingBox())!;
        expect(b.x).toBeGreaterThanOrEqual(0);
        expect(b.x + b.width).toBeLessThanOrEqual(size.width);
        expect(b.y).toBeGreaterThanOrEqual(0);
        expect(b.y + b.height).toBeLessThanOrEqual(size.height);
        await buttons.nth(i).click();
        await expect(menu).toHaveCount(0);
      }
    });
  });
}
