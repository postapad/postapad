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
    // The app bar is one row: the menu titles hide behind one "Menu" button that opens them as a list.
    const bar = (await page.locator(".menubar-wrap").boundingBox())!;
    expect(bar.height).toBeLessThan(60);
    const phoneMenu = page.getByTestId("menu-phone");
    await expect(page.locator(".menu-top").first()).toBeHidden();
    await phoneMenu.click();
    // Every top-level menu sits inside the window.
    const tops = page.locator(".menu-top");
    const n = await tops.count();
    expect(n).toBeGreaterThan(5);
    for (let i = 0; i < n; i++) {
      const box = (await tops.nth(i).boundingBox())!;
      expect(box.x).toBeGreaterThanOrEqual(0);
      expect(box.x + box.width).toBeLessThanOrEqual(391);
      expect(box.height).toBeLessThan(56); // no per-syllable wrap
    }
    // A title opens its items right under it, inside the window; choosing one closes the list.
    await page.getByTestId("menu-view").click();
    const pop = page.locator(".menu-pop");
    const popBox = (await pop.boundingBox())!;
    expect(popBox.x).toBeGreaterThanOrEqual(0);
    expect(popBox.x + popBox.width).toBeLessThanOrEqual(391);
    await page.getByTestId("cmd-view.toggleSidebar").click();
    await expect(page.locator(".menubar")).toBeHidden();
    await page.getByTestId("sidebar-toggle").click();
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
    await page.getByTestId("views-x").click();
    await expect(page.getByTestId("views-pane")).toBeHidden();
    await context.close();
  });
}
