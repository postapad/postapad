// Outside clicks on modal dialogs, and the sidebar closing an overlay pane over the editor.
import { ulid } from "@postapad/core";
import { expect, test } from "./fixtures";
import { seedNotes } from "./support/seed";

const note = (title: string) =>
  `---\nid: ${ulid()}\ncreated: 2026-01-01T00:00:00Z\npostapad: 1\n---\n# ${title}\n\nbody\n`;

test.beforeEach(async ({ page }) => {
  await page.goto("/");
  await page.waitForFunction(() => "__postapadTest" in globalThis);
  await seedNotes(page, [note("Alpha"), note("Beta")]);
  await page.reload();
  await page.getByTestId("note-row").first().waitFor();
});

/** Presses and releases the mouse at a point on the dimmed area, left of the dialog box. */
async function clickBackdrop(page: import("@playwright/test").Page, id: string) {
  const box = (await page.getByTestId(id).boundingBox())!;
  const x = Math.max(2, box.x / 2);
  const y = box.y + 10;
  await page.mouse.move(x, y);
  await page.mouse.down();
  await page.mouse.move(x, y);
  await page.mouse.up();
}

test("a click outside closes the palette, settings and shortcut dialogs", async ({ page }) => {
  await page.keyboard.press("Control+Shift+P");
  await expect(page.getByTestId("command-palette")).toBeVisible();
  await clickBackdrop(page, "command-palette");
  await expect(page.getByTestId("command-palette")).toBeHidden();

  await page.keyboard.press("Control+Shift+P");
  await page.getByRole("dialog").getByRole("combobox").fill("settings");
  await page.keyboard.press("Enter");
  await expect(page.getByTestId("settings-dialog")).toBeVisible();
  await clickBackdrop(page, "settings-dialog");
  await expect(page.getByTestId("settings-dialog")).toBeHidden();

  await page.getByRole("menuitem", { name: "Help" }).click();
  await page.getByRole("menuitem", { name: /Keyboard shortcuts/ }).click();
  await expect(page.getByTestId("shortcuts-dialog")).toBeVisible();
  await clickBackdrop(page, "shortcuts-dialog");
  await expect(page.getByTestId("shortcuts-dialog")).toBeHidden();
});

test("a drag that starts inside the dialog and ends outside keeps it open", async ({ page }) => {
  await page.keyboard.press("Control+Shift+P");
  await expect(page.getByTestId("command-palette")).toBeVisible();
  const box = (await page.getByTestId("command-palette").boundingBox())!;
  await page.mouse.move(box.x + 20, box.y + 20);
  await page.mouse.down();
  await page.mouse.move(2, box.y + 10);
  await page.mouse.up();
  await expect(page.getByTestId("command-palette")).toBeVisible();
});

test("a form with typed input ignores an outside click; an untouched one closes", async ({
  page,
}) => {
  await page.getByTestId("group-new").click();
  const dialog = page.getByTestId("group-name-dialog");
  await expect(dialog).toBeVisible();
  await dialog.getByRole("textbox").fill("Work");
  await clickBackdrop(page, "group-name-dialog");
  await expect(dialog).toBeVisible();
  await page.keyboard.press("Escape");
  await expect(dialog).toBeHidden();

  await page.getByTestId("group-new").click();
  await expect(dialog).toBeVisible();
  await clickBackdrop(page, "group-name-dialog");
  await expect(dialog).toBeHidden();
});

test("picking a note in the sidebar closes an open overlay pane", async ({ page }) => {
  for (const id of ["open-labels", "open-checkboxes", "open-graph", "open-split"]) {
    await page.getByTestId(id).click();
    await expect(page.getByTestId("views-pane")).toBeVisible();
    await page.getByTestId("note-row").nth(1).locator(".note-open").click();
    await expect(page.getByTestId("views-pane")).toBeHidden();
    await expect(page.locator(".cm-content")).toBeVisible();
  }
});
