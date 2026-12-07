// Sidebar groups: "No group" lists only loose notes, a clear way back out of a group, and deleting from the Trash.
import { expect, test } from "./fixtures";

declare global {
  interface Window {
    __postapadTest: { createInGroup(group: string, title: string): Promise<string> };
  }
}

const seed = async (page: import("@playwright/test").Page) => {
  await page.goto("/");
  await page.waitForFunction(() => "__postapadTest" in globalThis);
  await page.evaluate(async () => {
    const h = window.__postapadTest;
    await h.createInGroup("alpha", "One");
    await h.createInGroup("alpha/inner", "Two");
    await h.createInGroup("beta", "Three");
    await h.createInGroup("", "Loose");
  });
};

test("No group lists only the notes without a group", async ({ page }) => {
  await seed(page);
  const list = page.getByTestId("note-row");
  await expect(list).toHaveCount(4);
  await page.getByTestId("group-root-drop").click();
  await expect(list).toHaveCount(1);
  await expect(list.first()).toContainText("Loose");
  await expect(page.getByTestId("group-filter")).toContainText("No group");
  await page.getByTestId("group-crumb-root").click();
  await expect(list).toHaveCount(4);
});

test("a group can be left with the back button, the breadcrumb and the keyboard", async ({
  page,
}) => {
  await seed(page);
  const list = page.getByTestId("note-row");
  await page.locator('[data-path="alpha"]').dblclick();
  await expect(list).toHaveCount(2);
  await page.getByTestId("group-filter-up").click();
  await expect(page.getByTestId("group-filter")).toHaveCount(0);
  await expect(list).toHaveCount(4);

  await page.locator('[data-path="alpha"]').dblclick();
  await expect(list).toHaveCount(2);
  await page.getByTestId("group-crumb-root").click();
  await expect(list).toHaveCount(4);

  await page.locator('[data-path="alpha"]').dblclick();
  await page.locator('[data-path="alpha"]').focus();
  await page.keyboard.press("Alt+ArrowLeft");
  await expect(page.getByTestId("group-filter")).toHaveCount(0);

  await page.locator('[data-path="alpha"]').dblclick();
  await page.locator('[data-path="alpha"]').focus();
  await page.keyboard.press("Backspace");
  await expect(page.getByTestId("group-filter")).toHaveCount(0);
});

test("Backspace in the search field does not leave the group", async ({ page }) => {
  await seed(page);
  await page.locator('[data-path="alpha"]').dblclick();
  const search = page.locator(".sidebar-search input, input.sidebar-search").first();
  await search.fill("x");
  await page.keyboard.press("Backspace");
  await expect(page.getByTestId("group-filter")).toBeVisible();
});

test("trashed notes are deleted for good only after a confirmation", async ({ page }) => {
  await seed(page);
  for (const title of ["One", "Two"]) {
    const row = page.getByTestId("note-row").filter({ hasText: title });
    await row.hover();
    await row.getByRole("button", { name: "Move note to trash" }).click();
  }
  await page.getByTestId("view-trash").click();
  const list = page.getByTestId("note-row");
  await expect(list).toHaveCount(2);

  // Cancel keeps everything.
  const first = list.filter({ hasText: "One" });
  await first.hover();
  await first.getByTestId("note-purge").click();
  await expect(page.getByTestId("purge-dialog")).toContainText("1 note");
  await page.getByTestId("purge-cancel").click();
  await expect(list).toHaveCount(2);

  // Confirm deletes that one note.
  await first.hover();
  await first.getByTestId("note-purge").click();
  await page.getByTestId("purge-confirm").click();
  await expect(list).toHaveCount(1);

  // Empty trash names the number of notes.
  await page.getByTestId("trash-empty").click();
  await expect(page.getByTestId("purge-dialog")).toContainText("1 note");
  await page.getByTestId("purge-confirm").click();
  await expect(list).toHaveCount(0);
  await expect(page.getByTestId("trash-empty")).toHaveCount(0);
});

test("Empty trash with a search on says it deletes the notes the search hides too", async ({
  page,
}) => {
  await seed(page);
  for (const title of ["One", "Two"]) {
    const row = page.getByTestId("note-row").filter({ hasText: title });
    await row.hover();
    await row.getByRole("button", { name: "Move note to trash" }).click();
  }
  await page.getByTestId("view-trash").click();
  const list = page.getByTestId("note-row");
  await expect(list).toHaveCount(2);
  await page.locator(".sidebar-search input, input.sidebar-search").first().fill("One");
  await expect(list).toHaveCount(1);
  await page.getByTestId("trash-empty").click();
  await expect(page.getByTestId("purge-text")).toContainText("All 2 notes in the Trash");
  await expect(page.getByTestId("purge-text")).toContainText("including 1 the filter hides");
  await page.getByTestId("purge-cancel").click();
  await expect(page.getByTestId("purge-dialog")).not.toBeVisible();
});
