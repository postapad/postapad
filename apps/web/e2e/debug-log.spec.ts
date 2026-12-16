import { expect, test } from "./fixtures";

test("the debug window lists clicks and commands of the main window and never the typed text", async ({
  page,
}) => {
  await page.addInitScript(() => {
    localStorage.setItem("postapad:debug-level", "trace");
  });
  await page.goto("/");
  await page.getByTestId("new-note").first().click();
  await expect(page.getByTestId("editor")).toBeVisible();

  // Type into the editor: only key classes may reach the log.
  await page.getByTestId("editor").click();
  await page.keyboard.type("zebrasecretword");
  await page.keyboard.press("Control+B");

  // A command from the menu.
  await page.getByTestId("menu-help").click();
  await page
    .locator('[data-menu="help"] [role="menuitem"]', { hasText: "Keyboard shortcuts" })
    .click();
  await expect(page.getByTestId("shortcuts-dialog")).toBeVisible();
  await page.keyboard.press("Escape");

  // Open the debug window from Help.
  await page.getByTestId("menu-help").click();
  const popup = page.waitForEvent("popup");
  await page.locator('[data-menu="help"] [role="menuitem"]', { hasText: "Debug log" }).click();
  const w = await popup;
  await w.waitForLoadState();
  const list = w.getByTestId("debug-list");
  await expect(w.getByTestId("debug-window")).toBeVisible();

  // The click on the menu button and the command run are there.
  await expect(list).toContainText("ui.click");
  await expect(list).toContainText('"testid":"menu-help"');
  await expect(list).toContainText("help.shortcuts");
  await expect(list).toContainText('"source":"menu"');
  await expect(list).toContainText("Ctrl+B");

  // The typed text is not.
  const text = (await list.textContent()) ?? "";
  expect(text).not.toContain("zebra");
  expect(text).not.toContain("secretword");

  // Live: a later click in the main window shows up in the debug window.
  await page.getByTestId("menu-view").click();
  await expect(list).toContainText('"testid":"menu-view"');

  // The level filter and the search narrow the list.
  await w.getByTestId("debug-search").fill("menu-view");
  await expect(w.getByTestId("debug-row").first()).toContainText("menu-view");
  await w.getByTestId("debug-search").fill("");
  await w.getByTestId("debug-level").selectOption("error");
  await expect(w.getByTestId("debug-count")).toContainText(/^0 of /);

  // Clear empties the list.
  await w.getByTestId("debug-clear").click();
  await expect(w.getByTestId("debug-count")).toContainText(/^0 of 0/);
});
