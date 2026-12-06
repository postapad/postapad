import type { Page } from "@playwright/test";
import { expect, test } from "./fixtures";

// Wiki features: red links (create a note from a link that points nowhere), the outline panel, recent changes.

interface Editor {
  getValue(): string;
  setValue(text: string): void;
  getSelection(): { from: number; to: number };
  setSelection(from: number, to?: number): void;
}
interface Hook {
  setBody(id: string, body: string): Promise<void>;
  ids(): string[];
}
const value = (page: Page) =>
  page.evaluate(() =>
    (window as unknown as { __postapadEditor: Editor }).__postapadEditor.getValue(),
  );
const content = (page: Page) => page.locator(".editor-host .cm-content");
const current = (page: Page) =>
  page.locator("[data-testid=note-row] .note-open[aria-current=true]");

async function openModifier(page: Page): Promise<"Meta" | "Control"> {
  return (await page.evaluate(() => /Mac/i.test(navigator.platform))) ? "Meta" : "Control";
}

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

test.describe("red links", () => {
  test("a missing title link is drawn as a red link; clicking it offers to create the note", async ({
    page,
  }) => {
    const mod = await openModifier(page);
    await newNote(page, "# Source\nsee [[회의록]] and [[Plan]]\n");
    await expect(current(page)).toContainText("Source");
    await page.getByTestId("mode-full").click();
    const missing = page.locator(".cm-md-notelink-missing");
    await expect(missing).toHaveCount(2);
    const before = await value(page);

    await missing.first().click({ modifiers: [mod] });
    await expect(page.getByTestId("toast")).toContainText("No note “회의록” yet.");
    await page.getByTestId("toast-action").click();
    // The new note is shown and has the title; the source note's text did not change.
    await expect(current(page)).toContainText("회의록");
    await expect(page.getByTestId("note-row").filter({ hasText: "회의록" })).toHaveCount(1);
    await page.getByTestId("note-row").filter({ hasText: "Source" }).click();
    await expect(current(page)).toContainText("Source");
    await expect.poll(() => value(page)).toBe(before);
    // The link resolves now, without a reload.
    await expect(page.locator(".cm-md-notelink-missing")).toHaveCount(1);
    await expect(page.locator(".cm-md-notelink-ok")).toHaveCount(1);
  });

  test("[[ autocomplete offers Create note and inserts an id link in one undo step", async ({
    page,
  }) => {
    await newNote(page, "# Source\n");
    await content(page).click();
    await page.keyboard.press("Control+End");
    await page.keyboard.type("go [[Brand new");
    const create = page.locator("[data-testid=link-complete-item][data-create=true]");
    await expect(create).toHaveCount(1);
    await expect(create).toContainText("Create note “Brand new”");
    await create.click();
    await expect(page.getByTestId("note-row").filter({ hasText: "Brand new" })).toHaveCount(1);
    await expect.poll(() => value(page)).toMatch(/^# Source\ngo \[\[[0-9A-Z]{26}\|Brand new\]\]$/);
    await expect(current(page)).toContainText("Source"); // the editor stays on this note
    await page.keyboard.press("Control+z");
    await expect.poll(() => value(page)).toBe("# Source\ngo [[Brand new");
  });

  test("the broken links list creates the note for a missing title link", async ({ page }) => {
    await newNote(page, "# Dee\nsee [[Nowhere]]\n");
    await page.getByRole("menuitem", { name: "View", exact: true }).click();
    await page.getByRole("menuitemcheckbox", { name: "Show backlinks" }).click();
    await expect(page.getByTestId("broken-link")).toHaveCount(1);
    const btn = page.getByTestId("broken-create");
    await btn.click();
    await expect(page.getByTestId("note-row").filter({ hasText: "Nowhere" })).toHaveCount(1);
    await expect(page.getByTestId("broken-link")).toHaveCount(0);
    await expect(current(page)).toContainText("Dee");
  });
});
