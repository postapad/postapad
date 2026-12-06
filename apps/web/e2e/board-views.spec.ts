import { expect, test } from "./fixtures";

// The board and the cross-note views share the main pane: opening one leaves the other.
for (const style of ["classic", "cubical"] as const) {
  test(`${style}: a view tab opens over the shown board, and the board toggle returns to it`, async ({
    page,
  }) => {
    await page.addInitScript(
      (s: string) =>
        localStorage.setItem("postapad:settings", JSON.stringify({ uiStyle: s, theme: "light" })),
      style,
    );
    await page.goto("/");
    const toggle = page.getByTestId("board-toggle");
    await toggle.click();
    await expect(page.getByTestId("board")).toBeVisible();
    await expect(toggle).toHaveAttribute("aria-pressed", "true");

    const tab = page.getByTestId("open-labels");
    await tab.click();
    await expect(page.getByTestId("views-pane")).toBeVisible();
    await expect(tab).toHaveAttribute("aria-selected", "true");
    await expect(toggle).toHaveAttribute("aria-pressed", "false");
    await expect(page.getByTestId("board")).toBeHidden();

    await toggle.click();
    await expect(page.getByTestId("board")).toBeVisible();
    await expect(page.getByTestId("views-pane")).toBeHidden();
    await expect(tab).toHaveAttribute("aria-selected", "false");

    // The bar's two ways back.
    await tab.click();
    await page.getByTestId("views-back-board").click();
    await expect(page.getByTestId("board")).toBeVisible();
    await expect(page.getByTestId("views-pane")).toBeHidden();
    await tab.click();
    await page.getByTestId("views-close").click();
    await expect(page.getByTestId("views-pane")).toBeHidden();
    await expect(page.getByTestId("board")).toBeHidden();
    await toggle.click();

    // From the View menu and the palette too.
    await page.getByTestId("menu-notes").click();
    await page.getByTestId("cmd-view.checkboxes").click();
    await expect(page.getByTestId("views-pane")).toBeVisible();
    await expect(page.getByTestId("board")).toBeHidden();
    await toggle.click();
    await expect(page.getByTestId("board")).toBeVisible();
    await page.keyboard.press("Control+k");
    await page.locator(".palette-input").fill("calendar");
    await page.keyboard.press("Enter");
    await expect(page.getByTestId("views-pane")).toBeVisible();
    await expect(page.getByTestId("board")).toBeHidden();
  });
}
