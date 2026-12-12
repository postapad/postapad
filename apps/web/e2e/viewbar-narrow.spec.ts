// The view bar in a narrow editor pane (three side panels open). In cubical the tab strip is positioned, and a
// hidden (overflowed) tab used to take its width from the strip, so the number of tabs that fit flipped between
// two values forever and the page hung.
import { expect, test } from "./fixtures";
import { openSettingsCategory } from "./support/settings";

type Hook = { createInGroup(group: string, title: string): Promise<string> };

for (const style of ["cubical", "classic"]) {
  test(`${style}: a narrow view bar settles on a fixed set of tabs`, async ({ page }) => {
    await page.setViewportSize({ width: 1280, height: 800 });
    await page.goto("/");
    await page.waitForFunction(() => "__postapadTest" in globalThis);
    await page.evaluate(async () => {
      await (window as unknown as { __postapadTest: Hook }).__postapadTest.createInGroup(
        "",
        "Alpha",
      );
    });
    const palette = async (q: string) => {
      await page.keyboard.press("Control+Shift+P");
      await page.getByRole("dialog").getByRole("combobox").fill(q);
      await page.keyboard.press("Enter");
    };
    await palette("settings");
    const dialog = page.getByTestId("settings-dialog");
    await openSettingsCategory(page, "appearance");
    await dialog.getByLabel("Style").selectOption(style);
    await page.keyboard.press("Escape");
    await expect(dialog).toBeHidden();
    await page.getByTestId("note-row").filter({ hasText: "Alpha" }).click();
    await palette("Show outline");
    await page.getByTestId("properties-toggle").click();
    await palette("Show backlinks");
    // Size the window so the bar is 187 px wide: in cubical, the fit used to flip between 1 and 2 tabs at this width.
    const bar = page.locator(".viewbar");
    for (let i = 0; i < 3; i++) {
      const width = await bar.evaluate((el: HTMLElement) => el.clientWidth);
      if (width === 187) break;
      const viewport = page.viewportSize()!;
      await page.setViewportSize({ width: viewport.width + 187 - width, height: 800 });
    }
    expect(await bar.evaluate((el: HTMLElement) => el.clientWidth)).toBe(187);
    await expect(page.getByTestId("viewbar-more")).toBeVisible();

    // The pane narrows as the panels open: wait until the tabs that fit lie inside the bar...
    await expect
      .poll(() =>
        bar.evaluate((el: HTMLElement) => {
          const right = el.getBoundingClientRect().right;
          const fitting = [
            ...el.querySelectorAll<HTMLElement>('.viewbar-tabs [role="tab"]:not([data-overflow])'),
          ];
          return (
            fitting.length > 0 &&
            fitting.every((t) => t.getBoundingClientRect().right <= right + 0.5)
          );
        }),
      )
      .toBe(true);
    // ...then the set of fitting tabs settles and stays the same frame after frame (it used to flip forever and hang
    // the page). One late re-fit is allowed (a font chunk arriving can change tab widths once); a loop is not.
    const frames = await bar.evaluate(async (el: HTMLElement) => {
      const out: string[] = [];
      for (let i = 0; i < 40; i++) {
        await new Promise((r) => requestAnimationFrame(r));
        const tabs = [...el.querySelectorAll<HTMLElement>('.viewbar-tabs [role="tab"]')];
        out.push(tabs.map((t) => (t.dataset.overflow ? "-" : "+")).join(""));
      }
      return out;
    });
    const changes = frames.filter((f, i) => i > 0 && f !== frames[i - 1]).length;
    expect(changes, frames.join(" ")).toBeLessThanOrEqual(1);
    expect(new Set(frames.slice(-20)).size, frames.join(" ")).toBe(1);
  });
}
