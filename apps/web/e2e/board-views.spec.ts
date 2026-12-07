import { expect, test } from "./fixtures";

// A cross-note view opens in a side panel next to the editor or the sticky board; it can expand over the whole
// main pane, and the view bar tab, the board toggle and the panel stay in step.
for (const style of ["classic", "cubical"] as const) {
  test(`${style}: view panel beside the board, expand, back buttons, resize, toggle`, async ({
    page,
  }) => {
    await page.addInitScript(
      (s: string) =>
        localStorage.setItem("postapad:settings", JSON.stringify({ uiStyle: s, theme: "light" })),
      style,
    );
    await page.goto("/");
    const toggle = page.getByTestId("board-toggle");
    const board = page.getByTestId("board");
    const pane = page.getByTestId("views-pane");
    const tab = page.getByTestId("open-labels");
    await toggle.click();
    await expect(board).toBeVisible();

    // Side panel: the board stays visible on the left.
    await tab.click();
    await expect(pane).toBeVisible();
    await expect(pane).toHaveAttribute("data-expanded", "false");
    await expect(tab).toHaveAttribute("aria-selected", "true");
    await expect(board).toBeVisible();
    const b = (await board.boundingBox())!;
    const p = (await pane.boundingBox())!;
    expect(b.x + b.width).toBeLessThanOrEqual(p.x + 6);

    // Resize with the keyboard.
    const w0 = p.width;
    const splitter = page.getByTestId("views-splitter");
    await splitter.focus();
    await page.keyboard.press("ArrowLeft");
    await expect.poll(async () => (await pane.boundingBox())!.width).toBeGreaterThan(w0);

    // Expand fills the main pane; collapse returns to the side panel.
    await page.getByTestId("views-expand").click();
    await expect(pane).toHaveAttribute("data-expanded", "true");
    const ep = (await pane.boundingBox())!;
    const main = (await page.getByTestId("editor-pane").boundingBox())!;
    expect(ep.width).toBeGreaterThan(main.width * 0.9);
    await page.getByTestId("views-collapse").click();
    await expect(pane).toHaveAttribute("data-expanded", "false");

    // Expanded: back to board, back to note.
    await page.getByTestId("views-expand").click();
    await page.getByTestId("views-back-board").click();
    await expect(pane).toBeHidden();
    await expect(board).toBeVisible();
    await tab.click();
    await page.getByTestId("views-expand").click();
    await page.getByTestId("views-close").click();
    await expect(pane).toBeHidden();
    await expect(board).toBeHidden();
    await expect(toggle).toHaveAttribute("aria-pressed", "false");

    // The active tab again closes the panel; a new view opens collapsed.
    await tab.click();
    await expect(pane).toBeVisible();
    await tab.click();
    await expect(pane).toBeHidden();
    await tab.click();
    await page.getByTestId("views-expand").click();
    await page.getByTestId("open-checkboxes").click();
    await expect(pane).toHaveAttribute("data-expanded", "false");
    await page.getByTestId("views-x").click();
    await expect(pane).toBeHidden();

    // From the Notes menu and the palette too.
    await page.getByTestId("menu-notes").click();
    await page.getByTestId("cmd-view.checkboxes").click();
    await expect(pane).toBeVisible();
    await page.keyboard.press("Control+Shift+P");
    await page.locator(".palette-input").fill("calendar");
    await page.keyboard.press("Enter");
    await expect(page.getByTestId("open-calendar")).toHaveAttribute("aria-selected", "true");
  });
}
