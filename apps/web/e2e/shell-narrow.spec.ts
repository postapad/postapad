import { expect, test } from "./fixtures";

// Narrow desktop windows: the menubar never clips, the sidebar is an overlay with a visible toggle, and the view bar
// moves tabs that do not fit into a "more" menu. Both UI styles, Korean labels.
for (const style of ["classic", "cubical"] as const) {
  test(`${style}: narrow window keeps the menubar, sidebar toggle and view bar reachable`, async ({
    browser,
  }) => {
    const context = await browser.newContext({
      locale: "ko-KR",
      viewport: { width: 390, height: 800 },
    });
    const page = await context.newPage();
    await page.addInitScript(
      (s: string) =>
        localStorage.setItem("postapad:settings", JSON.stringify({ uiStyle: s, theme: "light" })),
      style,
    );
    await page.goto("/");
    // Every top-level menu sits inside the window.
    const tops = page.locator(".menu-top");
    const n = await tops.count();
    expect(n).toBeGreaterThan(5);
    for (let i = 0; i < n; i++) {
      const box = (await tops.nth(i).boundingBox())!;
      expect(box.x).toBeGreaterThanOrEqual(0);
      expect(box.x + box.width).toBeLessThanOrEqual(391);
      expect(box.height).toBeLessThan(40); // no per-syllable wrap
    }
    // The sidebar is an overlay with a visible toggle.
    const sidebar = page.getByTestId("sidebar");
    await expect(sidebar).toBeVisible();
    const toggle = page.getByTestId("sidebar-toggle");
    await expect(toggle).toBeVisible();
    await toggle.click();
    await expect(sidebar).toBeHidden();
    await toggle.click();
    await expect(sidebar).toBeVisible();
    await toggle.click();
    // The view bar overflows into a menu that opens with the keyboard.
    const more = page.getByTestId("viewbar-more");
    await expect(more).toBeVisible();
    await more.focus();
    await page.keyboard.press("Enter");
    const items = page.locator(".viewbar-menu [role=menuitem]");
    expect(await items.count()).toBeGreaterThan(0);
    await items.first().click();
    await expect(page.getByTestId("views-pane")).toBeVisible();
    // The open view is selected in the bar and the bar holds the close button.
    await expect(
      page
        .locator('.viewbar [role=tab][aria-selected="true"], .viewbar-more-btn[data-active="true"]')
        .first(),
    ).toBeAttached();
    await page.getByTestId("views-close").click();
    await expect(page.getByTestId("views-pane")).toBeHidden();
    await context.close();
  });
}
