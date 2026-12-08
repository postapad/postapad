// Trashing from the sidebar: the row button and the Delete key both offer Undo, Undo selects the note again, and
// removing the last row keeps the keyboard in the list area.
import { ulid } from "@postapad/core";
import { expect, test } from "./fixtures";
import { seedNotes } from "./support/seed";

const note = (title: string) =>
  `---\nid: ${ulid()}\ncreated: 2026-01-01T00:00:00Z\npostapad: 1\n---\n# ${title}\n\nbody\n`;

async function start(page: import("@playwright/test").Page, titles: string[]) {
  await page.goto("/");
  await page.waitForFunction(() => "__postapadTest" in globalThis);
  await seedNotes(page, titles.map(note));
  await page.reload();
  await page.getByTestId("note-row").first().waitFor();
}

test("the row trash button shows Moved to trash with Undo, and Undo selects the note", async ({
  page,
}) => {
  await start(page, ["Alpha", "Beta"]);
  const row = page.getByTestId("note-row").filter({ hasText: "Alpha" });
  await row.getByTestId("note-title").click();
  await expect(row).toHaveAttribute("data-selected", "true");
  await row.hover();
  await row.getByRole("button", { name: "Move note to trash" }).click();
  await expect(page.getByTestId("toast")).toContainText("Moved to trash");
  await expect(page.getByTestId("note-row")).toHaveCount(1);
  await page.getByTestId("toast").getByRole("button", { name: "Undo" }).click();
  const back = page.getByTestId("note-row").filter({ hasText: "Alpha" });
  await expect(back).toBeVisible();
  await expect(back).toHaveAttribute("data-selected", "true");
});

test("Delete then Undo selects the restored note; the last row leaves the focus in the list", async ({
  page,
}) => {
  await start(page, ["Only"]);
  await page.locator(".note-open").first().focus();
  await page.keyboard.press("Delete");
  await expect(page.getByTestId("toast")).toContainText("Moved to trash");
  await expect(page.getByTestId("sidebar-empty")).toBeFocused();
  await page.getByTestId("toast").getByRole("button", { name: "Undo" }).click();
  const row = page.getByTestId("note-row").filter({ hasText: "Only" });
  await expect(row).toHaveAttribute("data-selected", "true");
});
