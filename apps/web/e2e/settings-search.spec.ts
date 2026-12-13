import type { Page } from "@playwright/test";
import { expect, test } from "./fixtures";

async function openDialog(page: Page) {
  await page.keyboard.press("Control+Shift+P");
  await page.getByRole("dialog").getByRole("combobox").fill("settings");
  await page.keyboard.press("Enter");
  const dialog = page.getByTestId("settings-dialog");
  await expect(dialog).toBeVisible();
  return dialog;
}

test("searching shows the matching settings of every category, with their notes", async ({
  page,
}) => {
  await page.goto("/");
  const dialog = await openDialog(page);
  const box = dialog.getByTestId("settings-search");
  await box.fill("formula");

  await expect(dialog.getByTestId("settings-panel-editor")).toBeVisible();
  await expect(dialog.getByTestId("settings-math")).toBeVisible();
  await expect(dialog.locator("#settings-math-note")).toBeVisible();
  // Other settings of the same category, and other categories, are out of the way.
  await expect(dialog.getByTestId("settings-stamps")).toBeHidden();
  await expect(dialog.getByTestId("settings-panel-general")).toBeHidden();
  await expect(dialog.getByTestId("settings-cat-count-editor")).toHaveText("1");
  await expect(dialog.getByTestId("settings-cat-general")).toHaveAttribute("data-nomatch", "");

  // A word can match an option name; two categories show one after another.
  await box.fill("dark");
  await expect(dialog.getByTestId("settings-theme")).toBeVisible();
  await expect(dialog.getByTestId("settings-accent")).toBeHidden();
  await box.fill("trash");
  await expect(dialog.getByTestId("settings-discard-new")).toBeVisible();
  await expect(dialog.getByTestId("settings-prune-empty")).toBeVisible();
  await expect(dialog.getByTestId("settings-note-window")).toBeHidden();

  // A setting changed from the results applies, and the results stay.
  await dialog.getByTestId("settings-prune-empty").setChecked(true);
  await expect(dialog.getByTestId("settings-prune-empty")).toBeChecked();
  await expect(dialog.getByTestId("settings-discard-new")).toBeVisible();

  // Clearing the box brings back the category that was open.
  await box.fill("");
  await expect(dialog.getByTestId("settings-panel-general")).toBeVisible();
  await expect(dialog.getByTestId("settings-panel-editor")).toBeHidden();
  await expect(dialog.getByTestId("settings-lang")).toBeVisible();
});

test("words are matched together, and nothing found says so", async ({ page }) => {
  await page.goto("/");
  const dialog = await openDialog(page);
  const box = dialog.getByTestId("settings-search");
  // "editor" comes from the category name, "formula" from the setting.
  await box.fill("editor formula");
  await expect(dialog.getByTestId("settings-math")).toBeVisible();
  await expect(dialog.getByTestId("settings-editor")).toBeHidden();
  await box.fill("zqxjv");
  await expect(dialog.getByTestId("settings-search-status")).toHaveText(
    "No settings match “zqxjv”.",
  );
  await expect(dialog.locator(".settings-panel:not([hidden])")).toHaveCount(0);
});

test("Esc empties the search box first, then closes Settings", async ({ page }) => {
  await page.goto("/");
  const dialog = await openDialog(page);
  const box = dialog.getByTestId("settings-search");
  await box.fill("theme");
  await expect(dialog.getByTestId("settings-theme")).toBeVisible();
  await box.press("Escape");
  await expect(box).toHaveValue("");
  await expect(dialog).toBeVisible();
  await expect(dialog.getByTestId("settings-panel-general")).toBeVisible();
  await box.press("Escape");
  await expect(dialog).toBeHidden();
});

test("picking a category with matches jumps to them; one without ends the search", async ({
  page,
}) => {
  await page.goto("/");
  const dialog = await openDialog(page);
  const box = dialog.getByTestId("settings-search");
  await box.fill("trash");
  await expect(dialog.getByTestId("settings-cat-count-notes")).toBeVisible();
  // No tab counts as selected while results from several categories show.
  await expect(dialog.locator('[role="tab"][aria-selected="true"]')).toHaveCount(0);
  await dialog.getByTestId("settings-cat-notes").click();
  await expect(box).toHaveValue("trash");
  await expect(dialog.getByTestId("settings-prune-empty")).toBeInViewport();

  await dialog.getByTestId("settings-cat-history").click();
  await expect(box).toHaveValue("");
  await expect(dialog.getByTestId("settings-cat-history")).toHaveAttribute("aria-selected", "true");
  await expect(dialog.getByTestId("settings-panel-history")).toBeVisible();
  await expect(dialog.getByTestId("settings-panel-notes")).toBeHidden();

  await dialog.getByTestId("settings-cat-history").focus();
  await page.keyboard.press("Control+f");
  await expect(box).toBeFocused();
});

test("Esc in a setting found by search empties the search first", async ({ page }) => {
  await page.goto("/");
  const dialog = await openDialog(page);
  const box = dialog.getByTestId("settings-search");
  await box.fill("contrast");
  await dialog.getByTestId("settings-contrast").focus();
  await page.keyboard.press("Escape");
  await expect(dialog).toBeVisible();
  await expect(box).toHaveValue("");
  await expect(box).toBeFocused();
});

test("a word in a category name does not bring the whole category when settings match it", async ({
  page,
}) => {
  await page.goto("/");
  const dialog = await openDialog(page);
  const box = dialog.getByTestId("settings-search");
  await box.fill("note");
  // "Note row" says "note"; "Two note lists..." too; "Show a group's overview first" does not.
  await expect(dialog.getByTestId("settings-row-mode")).toBeVisible();
  await expect(dialog.getByTestId("settings-overview-first")).toBeHidden();
  // A dependent setting comes with the setting it depends on.
  await box.fill("item text");
  await expect(dialog.getByTestId("settings-reminder-text")).toBeVisible();
  await expect(dialog.getByTestId("settings-reminders")).toBeVisible();
});

test("a search is not kept after Settings closes", async ({ page }) => {
  await page.goto("/");
  let dialog = await openDialog(page);
  await dialog.getByTestId("settings-search").fill("formula");
  await dialog.getByRole("button", { name: "Close", exact: true }).click();
  await expect(dialog).toBeHidden();
  dialog = await openDialog(page);
  await expect(dialog.getByTestId("settings-search")).toHaveValue("");
  await expect(dialog.getByTestId("settings-panel-general")).toBeVisible();
  await expect(dialog.getByTestId("settings-stamps")).toBeAttached();
  await expect(dialog.locator("[data-search-miss]")).toHaveCount(0);
});

test("search works in Korean", async ({ page }) => {
  await page.goto("/");
  const dialog = await openDialog(page);
  await dialog.getByTestId("settings-lang").selectOption("ko");
  const box = dialog.getByRole("searchbox", { name: "설정 검색" });
  await box.fill("테마");
  await expect(dialog.getByTestId("settings-theme")).toBeVisible();
  await expect(dialog.getByTestId("settings-lang")).toBeHidden();
});
