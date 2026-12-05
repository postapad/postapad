// Deleting a group moves its notes to the trash after a confirmation; restoring the group brings the notes and
// their folders back. Works from the keyboard.
import { expect, test } from "./fixtures";

declare global {
  interface Window {
    __postapadTest: { createInGroup(group: string, title: string): Promise<string> };
  }
}

test("delete a nested group, see it in the trash, restore it", async ({ page }) => {
  await page.goto("/");
  await page.waitForFunction(() => "__postapadTest" in globalThis);
  await page.evaluate(async () => {
    const h = window.__postapadTest;
    await h.createInGroup("work", "Plan");
    await h.createInGroup("work/meetings", "Monday");
    await h.createInGroup("work/meetings/2026", "Review");
    await h.createInGroup("", "Loose note");
  });

  const rows = page.getByTestId("group-row");
  // The tree starts collapsed: only the top-level group shows. Expand it fully from the keyboard.
  await expect(rows).toHaveCount(1);
  await rows.nth(0).focus();
  await page.keyboard.press("ArrowRight");
  await page.keyboard.press("ArrowDown");
  await page.keyboard.press("ArrowRight");
  await expect(rows).toHaveCount(3);
  await rows.nth(0).focus();
  await expect(rows.nth(0)).toContainText("work");
  await expect(rows.nth(0).getByTestId("group-name")).toContainText("3");
  await expect(page.getByTestId("view-notes")).toContainText("4");

  // Keyboard: focus the group, open its menu with the Menu key, choose Delete group.
  await page.keyboard.press("ContextMenu");
  await expect(page.getByTestId("group-menu")).toBeVisible();
  await expect(page.getByTestId("group-show-notes")).toBeFocused(); // the first item
  await page.keyboard.press("ArrowUp"); // wraps to the last item
  await expect(page.getByTestId("group-delete")).toBeFocused();
  await page.keyboard.press("Enter");

  const dialog = page.getByTestId("group-delete-dialog");
  await expect(dialog).toBeVisible();
  await expect(dialog).toContainText("work");
  await expect(dialog).toContainText("3 notes");
  await expect(dialog).toContainText("Trash");
  await expect(page.getByTestId("group-delete-cancel")).toBeFocused();

  // Cancel keeps everything.
  await page.keyboard.press("Escape");
  await expect(dialog).toBeHidden();
  await expect(rows).toHaveCount(3);

  // Right-click opens the same menu; confirm this time.
  await rows.nth(0).click({ button: "right" });
  await page.getByTestId("group-delete").click();
  await page.getByTestId("group-delete-confirm").click();

  await expect(rows).toHaveCount(0);
  await expect(page.getByTestId("view-notes")).toContainText("1");
  await expect(page.getByTestId("view-trash")).toContainText("3");

  await page.getByTestId("view-trash").click();
  await expect(page.getByTestId("note-row")).toHaveCount(3);
  const trashed = page.getByTestId("trashed-group-row");
  await expect(trashed).toHaveCount(1);
  await expect(trashed).toContainText("work");
  await trashed.getByTestId("group-restore").click();

  await expect(page.getByTestId("view-trash")).toContainText("0");
  await page.getByTestId("view-notes").click();
  // The expanded state is remembered, so the restored group comes back open.
  await expect(rows).toHaveCount(3);
  await expect(rows.nth(0)).toHaveAttribute("data-path", "work");
  await expect(rows.nth(1)).toHaveAttribute("data-path", "work/meetings");
  await expect(rows.nth(2)).toHaveAttribute("data-path", "work/meetings/2026");
  await expect(page.getByTestId("view-notes")).toContainText("4");
});
