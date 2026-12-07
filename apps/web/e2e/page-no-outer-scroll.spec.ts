// The page itself never scrolls: at every interface size the document is exactly the viewport, so the editor area
// shrinks instead of an outer scrollbar appearing. Classic (space-taking) scrollbars are needed to see this.
import { expect, test } from "./fixtures";

test.use({ launchOptions: { ignoreDefaultArgs: ["--hide-scrollbars"] } });

for (const style of ["cubical", "classic"] as const) {
  for (const scale of [0.9, 1, 1.1, 1.25, 1.5, 1.75, 2]) {
    test(`no outer scrollbar: ${style} style, interface size ${scale}`, async ({
      page,
      browserName,
    }) => {
      test.skip(
        browserName !== "chromium",
        "classic scrollbars are switched on through a Chromium flag",
      );
      await page.addInitScript(
        ({ key, value }) => {
          try {
            localStorage.setItem(key, value);
          } catch {
            /* unavailable: the test then runs at defaults */
          }
        },
        { key: "postapad:settings", value: JSON.stringify({ uiScale: scale, uiStyle: style }) },
      );
      for (const size of [
        { width: 1280, height: 800 },
        { width: 900, height: 600 },
      ]) {
        await page.setViewportSize(size);
        await page.goto("/");
        await expect(page.getByTestId("menu-view")).toBeVisible();
        const m = await page.evaluate(() => {
          const d = document.documentElement;
          return {
            zoom: d.style.zoom,
            sw: d.scrollWidth,
            sh: d.scrollHeight,
            cw: d.clientWidth,
            ch: d.clientHeight,
            iw: window.innerWidth,
            ih: window.innerHeight,
          };
        });
        expect(m.zoom).toBe(String(scale));
        // No vertical or horizontal scrollbar takes space (viewport == client area) and nothing overflows it.
        expect(m.iw - m.cw).toBe(0);
        expect(m.ih - m.ch).toBe(0);
        expect(m.sw).toBeLessThanOrEqual(m.cw);
        expect(m.sh).toBeLessThanOrEqual(m.ch);
      }
    });
  }
}
