import type { Page } from "@playwright/test";
import { expect, test } from "./fixtures";

// Split a note into notes at its headings (Notes > Split into notes), and the "Inline notes" toolbar toggle that
// draws block note embeds as boxes or as one-line links without touching the note text.

interface Editor {
  getValue(): string;
}
interface Hook {
  setBody(id: string, body: string): Promise<void>;
  setText(id: string, text: string): Promise<void>;
  text(id: string): Promise<string>;
  ids(): string[];
  stored(): Promise<{ id: string; group: string; trashed: boolean }[]>;
}
const hook = <T>(page: Page, fn: (h: Hook) => T | Promise<T>) =>
  page.evaluate(
    ([src]) =>
      (0, eval)(src as string)((globalThis as unknown as { __postapadTest: Hook }).__postapadTest),
    [fn.toString()],
  ) as Promise<T>;
const textOf = (page: Page, id: string) =>
  page.evaluate(
    (i) => (globalThis as unknown as { __postapadTest: Hook }).__postapadTest.text(i),
    id,
  );
const value = (page: Page) =>
  page.evaluate(() =>
    (window as unknown as { __postapadEditor: Editor }).__postapadEditor.getValue(),
  );

async function newNote(page: Page, body: string): Promise<string> {
  const before = await page.locator("[data-testid=note-row]").count();
  await page.getByTestId("new-note").click();
  await expect(page.getByTestId("note-row")).toHaveCount(before + 1);
  const id = (await hook(page, (h) => h.ids())).at(-1)!;
  await page.evaluate(
    ([i, b]) => (globalThis as unknown as { __postapadTest: Hook }).__postapadTest.setBody(i!, b!),
    [id, body],
  );
  return id.toUpperCase();
}

async function openSplit(page: Page): Promise<void> {
  await page.getByTestId("menu-notes").click();
  await page.getByRole("menuitem", { name: /Split into notes/ }).click();
  await expect(page.getByTestId("split-note-dialog")).toBeVisible();
}

const BODY = "intro\n\n## One\nfirst\n\n## Two\nsecond\n";
let parent = "";

test.beforeEach(async ({ page }) => {
  await page.addInitScript(() => {
    (window as unknown as { __postapadE2E: boolean }).__postapadE2E = true;
  });
  await page.goto("/");
  await page.waitForFunction(() => "__postapadTest" in globalThis && "__postapadEditor" in window);
  parent = await newNote(page, BODY);
  await expect.poll(() => value(page)).toContain("second");
});

test("split makes one note per section and leaves embed lines; Undo restores the parent", async ({
  page,
}) => {
  const before = (await hook(page, (h) => h.stored())).length;
  await openSplit(page);
  await expect(page.getByTestId("split-part")).toHaveCount(2);
  await page.getByTestId("split-note-dialog").getByRole("button", { name: "Split" }).click();
  await expect(page.getByTestId("split-note-dialog")).toBeHidden();
  await expect.poll(async () => (await hook(page, (h) => h.stored())).length).toBe(before + 2);
  const text = await textOf(page, parent);
  expect(text.match(/!\[\[[0-9A-Z]{26}\|(One|Two)\]\]/g)).toHaveLength(2);
  expect(text).toContain("intro");
  expect(text).not.toContain("first");
  await page.getByRole("button", { name: "Undo" }).click();
  await expect.poll(async () => (await textOf(page, parent)).endsWith(BODY)).toBe(true);
  await expect
    .poll(async () => (await hook(page, (h) => h.stored())).filter((n) => n.trashed).length)
    .toBe(2);
});

test("a parent changed after the dialog opened is not written; the new notes go to the Trash", async ({
  page,
}) => {
  await openSplit(page);
  const other = `---\nid: ${parent}\n---\nchanged elsewhere\n`;
  await page.evaluate(
    ([i, x]) => (globalThis as unknown as { __postapadTest: Hook }).__postapadTest.setText(i!, x!),
    [parent, other],
  );
  await page.getByTestId("split-note-dialog").getByRole("button", { name: "Split" }).click();
  await expect
    .poll(async () => (await hook(page, (h) => h.stored())).filter((n) => n.trashed).length)
    .toBe(2);
  expect(await textOf(page, parent)).toBe(other);
});

test("the Inline notes toggle draws embeds as links and back without changing the text", async ({
  page,
}) => {
  const target = await newNote(page, "# Target\n\nbody text\n");
  const host = await newNote(page, `# Host\n\n![[${target}|Target]]\n\nafter\n`);
  expect(host).not.toBe(target);
  await page.getByTestId("mode-formatted").click();
  await expect(page.getByTestId("note-embed")).toHaveCount(1);
  const stored = await value(page);
  await page.getByTestId("embed-display-toggle").click();
  await expect(page.getByTestId("note-embed-chip")).toHaveCount(1);
  await expect(page.getByTestId("note-embed")).toHaveCount(0);
  expect(await value(page)).toBe(stored);
  await page.getByTestId("embed-display-toggle").click();
  await expect(page.getByTestId("note-embed")).toHaveCount(1);
  await expect(page.getByTestId("note-embed-chip")).toHaveCount(0);
  expect(await value(page)).toBe(stored);
});
