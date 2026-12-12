// Owner feedback batch: empty and text lines have the same height, the new-note chord hint in a browser tab,
// Merge topics undo, tooltips for the code note explanation, and a fenced block in a nested quote.
import type { Page } from "@playwright/test";
import { expect, test } from "./fixtures";

interface Editor {
  getValue(): string;
  setValue(text: string): void;
}
interface Store {
  ids(): string[];
  text(id: string): Promise<string>;
  setText(id: string, text: string): Promise<void>;
}
const content = (page: Page) => page.locator(".editor-host .cm-content");
const setValue = (page: Page, text: string) =>
  page.evaluate(
    (t) => (window as unknown as { __postapadEditor: Editor }).__postapadEditor.setValue(t),
    text,
  );

test.beforeEach(async ({ page }) => {
  await page.addInitScript(() => {
    (window as unknown as { __postapadE2E: boolean }).__postapadE2E = true;
  });
  await page.goto("/");
  await page.waitForFunction(() => "__postapadEditor" in window && "__postapadTest" in window);
  await page.getByTestId("new-note").click();
  await expect(content(page)).toHaveAttribute("contenteditable", "true");
});

async function lineHeights(page: Page): Promise<number[]> {
  return page
    .locator(".editor-host .cm-line")
    .evaluateAll((els) => els.map((el) => Math.round(el.getBoundingClientRect().height)));
}

for (const mode of ["formatted", "full"] as const) {
  test(`${mode} view: an empty line made with Enter is as tall as a typed line`, async ({
    page,
  }) => {
    await page.getByTestId(`mode-${mode}`).click();
    await content(page).click();
    await page.keyboard.type("first line");
    await page.keyboard.press("Enter");
    await page.keyboard.press("Enter");
    await page.keyboard.type("second line");
    await page.keyboard.press("Enter");
    await page.keyboard.press("Enter");
    await page.keyboard.press("Enter");
    await page.keyboard.type("third line");
    const heights = await lineHeights(page);
    expect(heights.length).toBeGreaterThanOrEqual(6);
    expect(new Set(heights).size).toBe(1);
  });
}

test("a browser tab says once which chord makes a new note", async ({ page }) => {
  await page.getByTestId("menu-file").click();
  await page.getByTestId("cmd-file.newNote").click();
  await expect(page.getByTestId("toast")).toContainText("Alt+N");
  await expect(page.getByTestId("toast")).toContainText("Ctrl+N");
  await expect(page.getByTestId("toast")).toBeHidden({ timeout: 15_000 });
  await page.getByTestId("menu-file").click();
  await page.getByTestId("cmd-file.newNote").click();
  // The empty notes the two commands made are cleaned up as the next one is made, so rows are not counted.
  await expect(page.getByTestId("toast")).toBeHidden();
});

test("Merge topics can be undone from the toast", async ({ page }) => {
  const ids = await page.evaluate(() =>
    (globalThis as unknown as { __postapadTest: Store }).__postapadTest.ids(),
  );
  const id = ids[0]!;
  await page.evaluate(async (i) => {
    const s = (globalThis as unknown as { __postapadTest: Store }).__postapadTest;
    const text = await s.text(i);
    await s.setText(i, text.replace(/\n---\n/, "\ntopics:\n  - Design\n  - alpha\n---\n"));
  }, id);
  const stored = () =>
    page.evaluate(
      (i) => (globalThis as unknown as { __postapadTest: Store }).__postapadTest.text(i),
      id,
    );
  await page.getByTestId("topic-chips-toggle").click();
  await page
    .getByTestId("topic-chip")
    .filter({ hasText: "alpha" })
    .getByTestId("topic-merge")
    .click();
  const dialog = page.getByTestId("topic-merge-dialog");
  await dialog.getByTestId("topic-merge-into").fill("Beta");
  await dialog.getByTestId("topic-merge-dialog-confirm").click();
  await expect.poll(stored).toContain("Beta");
  await page.getByTestId("toast-action").click();
  await expect.poll(stored).toContain("topics: [Design, alpha]");
  expect(await stored()).not.toContain("Beta");
});

test("the code note explanation is also a tooltip on its menu item and palette row", async ({
  page,
}) => {
  const text = "Treat the whole note as source code";
  await page.getByTestId("menu-notes").click();
  await expect(page.getByTestId("cmd-note.code")).toHaveAttribute("title", new RegExp(text));
  await page.keyboard.press("Escape");
  await page.keyboard.press("Control+Shift+P");
  await page.getByRole("dialog").getByRole("combobox").fill("code note");
  await expect(page.locator("[data-command='note.code']")).toHaveAttribute(
    "title",
    new RegExp(text),
  );
});

test("a fenced block with a language in a nested quote is highlighted", async ({ page }) => {
  await content(page).click();
  await setValue(page, "> quote\n>\n> > ```js\n> > const a = 1;\n> > ```\n");
  for (const mode of ["markdown", "formatted", "full"] as const) {
    await page.getByTestId(`mode-${mode}`).click();
    await expect(content(page).locator(".hl-keyword", { hasText: "const" })).toHaveCount(1);
  }
});
