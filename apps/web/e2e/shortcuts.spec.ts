// File shortcuts (new note, save now) and the note list keys (Delete to trash, A to archive).
import { ulid } from "@postapad/core";
import { expect, test } from "./fixtures";
import { seedNotes } from "./support/seed";

const note = (title: string) =>
  `---\nid: ${ulid()}\ncreated: 2026-01-01T00:00:00Z\npostapad: 1\n---\n# ${title}\n\nbody\n`;

test.beforeEach(async ({ page }) => {
  await page.goto("/");
  await page.waitForFunction(() => "__postapadTest" in globalThis);
  await seedNotes(page, [note("Alpha"), note("Beta"), note("Gamma")]);
  await page.reload();
  await page.getByTestId("note-row").first().waitFor();
});

const titles = (page: import("@playwright/test").Page) =>
  page.getByTestId("note-row").getByTestId("note-title").allTextContents();

test("Ctrl+N creates a note and puts the cursor in the editor", async ({ page }) => {
  const before = (await titles(page)).length;
  await page.locator(".note-open").first().focus();
  await page.keyboard.press("Control+KeyN");
  await expect(page.getByTestId("note-row")).toHaveCount(before + 1);
  await expect(page.locator(".cm-content")).toBeFocused();
  await page.keyboard.type("Typed right away");
  await expect(page.locator(".cm-content")).toContainText("Typed right away");
});

test("File > New note works from the menu and focuses the editor", async ({ page }) => {
  const before = (await titles(page)).length;
  await page.getByRole("menuitem", { name: "File" }).click();
  await expect(page.getByRole("menuitem", { name: /New note/ })).toContainText("Ctrl+N");
  await expect(page.getByRole("menuitem", { name: /^Save/ })).toContainText("Ctrl+S");
  await page.getByRole("menuitem", { name: /New note/ }).click();
  await expect(page.getByTestId("note-row")).toHaveCount(before + 1);
  await expect(page.locator(".cm-content")).toBeFocused();
});

test("Ctrl+S saves now, shows Saved and never reaches the browser's save dialog", async ({
  page,
}) => {
  await page.evaluate(() => {
    (window as unknown as { __prevented: boolean[] }).__prevented = [];
    // Capture on window, registered after the app's own: it sees the event once the app has handled it.
    window.addEventListener(
      "keydown",
      (e) => {
        if (e.ctrlKey && e.code === "KeyS")
          (window as unknown as { __prevented: boolean[] }).__prevented.push(e.defaultPrevented);
      },
      true,
    );
  });
  await page.getByTestId("note-row").first().getByTestId("note-title").click();
  await page.locator(".cm-content").click();
  await page.keyboard.press("Control+End");
  await page.keyboard.type(" saved-now");
  await page.keyboard.press("Control+KeyS");
  await expect(page.getByTestId("toast")).toContainText("Saved");
  expect(
    await page.evaluate(() => (window as unknown as { __prevented: boolean[] }).__prevented),
  ).toEqual([true]);
  // Stored without waiting for the debounce: a reload right away keeps the text.
  await page.reload();
  await page.getByTestId("note-row").first().waitFor();
  await page.getByTestId("note-row").first().getByTestId("note-title").click();
  await expect(page.locator(".cm-content")).toContainText("saved-now");
});

test("Delete in the list moves the note to the trash and Undo brings it back", async ({ page }) => {
  expect(await titles(page)).toHaveLength(3);
  const first = (await titles(page))[0]!;
  await page.locator(".note-open").first().focus();
  await page.keyboard.press("Delete");
  await expect(page.getByTestId("note-row")).toHaveCount(2);
  await expect(page.getByTestId("toast")).toContainText("Moved to trash");
  // The keyboard stays in the list, on the row that took its place.
  await expect(page.locator(".note-row .note-open:focus")).toHaveCount(1);
  await page.getByTestId("toast-action").click();
  await expect(page.getByTestId("note-row")).toHaveCount(3);
  expect(await titles(page)).toContain(first);
});

test("A in the list archives and unarchives; typing the letter in the editor does not", async ({
  page,
}) => {
  await page.locator(".note-open").first().focus();
  await page.keyboard.press("a");
  await expect(page.getByTestId("note-row")).toHaveCount(2);
  await page.getByTestId("view-archive").click();
  await expect(page.getByTestId("note-row")).toHaveCount(1);
  await page.locator(".note-open").first().focus();
  await page.keyboard.press("a");
  await expect(page.getByTestId("note-row")).toHaveCount(0);
  await page.getByTestId("view-notes").click();
  await expect(page.getByTestId("note-row")).toHaveCount(3);

  await page.getByTestId("note-row").first().getByTestId("note-title").click();
  await page.locator(".cm-content").click();
  await page.keyboard.type("a Delete");
  await page.keyboard.press("Delete");
  await expect(page.getByTestId("note-row")).toHaveCount(3);
});
