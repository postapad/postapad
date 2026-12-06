// Sticky board scrollbars: a board much larger than its stickers shows no scrollbar, and the scrollbars never
// toggle frame to frame. Classic (space-taking) scrollbars are needed to see this, so Chromium only.
import { expect, test } from "./fixtures";

type Hook = { createInGroup(group: string, title: string): Promise<string> };

test.use({ launchOptions: { ignoreDefaultArgs: ["--hide-scrollbars"] } });

test("a board larger than its stickers has steady scrollbars and none it does not need", async ({
  page,
  browserName,
}) => {
  test.skip(
    browserName !== "chromium",
    "classic scrollbars are switched on through a Chromium flag",
  );
  await page.setViewportSize({ width: 1280, height: 800 });
  await page.goto("/");
  await page.waitForFunction(() => "__postapadTest" in globalThis);
  await page.evaluate(async () => {
    await (window as unknown as { __postapadTest: Hook }).__postapadTest.createInGroup("", "Alpha");
  });
  await page.getByTestId("note-row").filter({ hasText: "Alpha" }).click({ button: "right" });
  await page.getByTestId("note-menu-board").click();
  await page.getByTestId("menu-view").click();
  await page.getByRole("menuitemcheckbox", { name: "Show sticky board" }).click();
  await expect(page.getByTestId("board-card")).toHaveCount(1);

  // Grow the window a pixel at a time: at some sizes, sizing the plane from the measured client area used to flip
  // both scrollbars every frame.
  for (let width = 1200; width < 1240; width++) {
    const height = 790 + (width % 7);
    await page.setViewportSize({ width, height });
    const bars = await page.getByTestId("board-canvas").evaluate(async (c: HTMLElement) => {
      const seen = new Set<string>();
      for (let i = 0; i < 20; i++) {
        await new Promise((r) => requestAnimationFrame(r));
        seen.add(`${c.offsetWidth - c.clientWidth},${c.offsetHeight - c.clientHeight}`);
      }
      return [...seen];
    });
    expect(bars, `scrollbars at ${width}x${height}`).toEqual(["0,0"]);
  }
});
