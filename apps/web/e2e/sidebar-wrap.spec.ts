import { expect, test } from "./fixtures";

// Korean breaks between any two syllables: sidebar buttons and tabs must stay on one line and keep their labels.
for (const style of ["classic", "cubical"] as const) {
  test(`${style}: Korean sidebar buttons and tabs stay single-line at the minimum sidebar width`, async ({
    browser,
  }) => {
    const context = await browser.newContext({
      locale: "ko-KR",
      viewport: { width: 1280, height: 800 },
    });
    const page = await context.newPage();
    await page.addInitScript(
      (s: string) =>
        localStorage.setItem(
          "postapad:settings",
          JSON.stringify({ uiStyle: s, sidebarWidth: 180, theme: "light" }),
        ),
      style,
    );
    await page.goto("/");
    await expect(page.locator("html")).toHaveAttribute("lang", "ko");
    await expect(page.getByTestId("sidebar")).toBeVisible();
    const buttons = page.locator(
      ".sidebar-views .view-tab, .views-nav .view-tab, .pinned-filter, .sidebar-head .view-tab",
    );
    expect(await buttons.count()).toBeGreaterThan(4);
    const bad = await buttons.evaluateAll((els) =>
      els
        .map((el) => {
          const r = el.getBoundingClientRect();
          const label = el.querySelector(".view-label");
          const text = label ?? el;
          const lineH = parseFloat(getComputedStyle(el).lineHeight) || 20;
          return {
            name: el.textContent,
            h: r.height,
            lineH,
            clipped: label ? false : el.scrollWidth > el.clientWidth + 1,
            labelWraps: text.getClientRects().length > 1 && label === null,
            minH: parseFloat(getComputedStyle(el).minHeight) || 0,
          };
        })
        .filter((b) => b.h > Math.max(b.minH, b.lineH + 16) + 2 || b.clipped),
    );
    expect(bad).toEqual([]);
    await context.close();
  });
}
