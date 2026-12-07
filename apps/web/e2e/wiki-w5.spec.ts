import type { Page } from "@playwright/test";
import { expect, test } from "./fixtures";

// Link maintenance view: wanted notes, orphans, duplicate titles.

interface Hook {
  setBody(id: string, body: string): Promise<void>;
  ids(): string[];
}
const current = (page: Page) =>
  page.locator("[data-testid=note-row] .note-open[aria-current=true]");

async function newNote(page: Page, body: string): Promise<string> {
  const before = await page.locator("[data-testid=note-row]").count();
  await page.getByTestId("new-note").click();
  await expect(page.getByTestId("note-row")).toHaveCount(before + 1);
  const ids = await page.evaluate(() =>
    (globalThis as unknown as { __postapadTest: Hook }).__postapadTest.ids(),
  );
  const id = ids[ids.length - 1]!;
  await page.evaluate(
    ([i, b]) => (globalThis as unknown as { __postapadTest: Hook }).__postapadTest.setBody(i!, b!),
    [id, body],
  );
  return id.toUpperCase();
}

test.beforeEach(async ({ page }) => {
  await page.addInitScript(() => {
    (window as unknown as { __postapadE2E: boolean }).__postapadE2E = true;
  });
  await page.goto("/");
  await page.waitForFunction(() => "__postapadTest" in globalThis && "__postapadEditor" in window);
});

test.describe("links view", () => {
  test("wanted notes, create removes the row, orphans and duplicate titles", async ({ page }) => {
    await newNote(page, "# Source\nsee [[Ghost]] and [[ghost]] and [[Other]]\n");
    await newNote(page, "# Other\n[[Ghost]]\n");
    await newNote(page, "# Twin\n");
    await newNote(page, "# Twin\n");
    await expect(page.getByTestId("note-row")).toHaveCount(4);

    await page.getByTestId("open-links").click();
    await expect(page.getByTestId("links-view")).toBeVisible();

    // Wanted: one title, linked from two notes; expanding lists them.
    const row = page.getByTestId("links-wanted-row");
    await expect(row).toHaveCount(1);
    await expect(row).toContainText("Ghost");
    await expect(page.getByTestId("links-wanted-count")).toContainText("2");
    await row.getByTestId("links-wanted-toggle").click();
    await expect(page.getByTestId("links-sources").getByTestId("links-note-row")).toHaveCount(2);

    // Orphans: Source (nothing links to it) and the two Twin notes; Other is linked.
    await page.getByTestId("links-tab-orphans").click();
    await expect(page.getByTestId("links-note-row")).toHaveCount(3);
    await expect(page.getByTestId("links-orphans")).not.toContainText("Other");

    // Duplicate titles: Twin x2.
    await page.getByTestId("links-tab-duplicates").click();
    const group = page.getByTestId("links-duplicate-group");
    await expect(group).toHaveCount(1);
    await expect(group.getByTestId("links-note-row")).toHaveCount(2);

    // Keyboard: arrows move between rows.
    await group.getByTestId("links-note-open").first().focus();
    await page.keyboard.press("ArrowDown");
    await expect(group.getByTestId("links-note-open").nth(1)).toBeFocused();

    // Creating the wanted note removes the row; no note text was changed.
    await page.getByTestId("links-tab-wanted").click();
    await page.getByTestId("links-create").click();
    await expect(page.getByTestId("links-wanted-empty")).toBeVisible();
    await expect(page.getByTestId("note-row")).toHaveCount(5);
    // The new note has no incoming... it is linked, so not an orphan; the Orphans tab still lists three.
    await page.getByTestId("links-tab-orphans").click();
    await expect(page.getByTestId("links-note-row")).toHaveCount(3);

    // Opening a row shows the note.
    await page.getByTestId("links-tab-duplicates").click();
    await group.getByTestId("links-note-open").first().click();
    await expect(page.getByTestId("links-view")).toHaveCount(0);
    await expect(current(page)).toContainText("Twin");
  });

  test("reachable from the View menu and the palette", async ({ page }) => {
    await page.getByRole("menuitem", { name: "View", exact: true }).click();
    await page.getByRole("menuitem", { name: /link maintenance/i }).click();
    await expect(page.getByTestId("links-view")).toBeVisible();
    await expect(page.getByTestId("links-wanted-empty")).toBeVisible();
    await page.getByTestId("views-x").click();
    await expect(page.getByTestId("links-view")).toHaveCount(0);

    const mod = (await page.evaluate(() => /Mac/i.test(navigator.platform))) ? "Meta" : "Control";
    await page.keyboard.press(`${mod}+Shift+P`);
    await page.getByTestId("command-palette").getByRole("combobox").fill("link maintenance");
    await page.keyboard.press("Enter");
    await expect(page.getByTestId("links-view")).toBeVisible();
  });
});
