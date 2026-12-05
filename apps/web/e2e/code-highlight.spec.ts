// Syntax highlighting of fenced code blocks (all editor modes, also inside quotes) and of code notes with a
// language; the code note explanation (menu line, properties picker, editor badge). Text stays byte-exact.
import type { Page } from "@playwright/test";
import { expect, test } from "./fixtures";

interface EditorHook {
  getValue(): string;
  setValue(v: string): void;
}
interface NotesHook {
  ids(): string[];
  text(id: string): Promise<string>;
}
const stored = (page: Page) =>
  page.evaluate(async () => {
    const h = (window as unknown as { __postapadTest: NotesHook }).__postapadTest;
    return h.text(h.ids()[0]!);
  });
const content = (page: Page) => page.locator(".editor-host .cm-content");

test.beforeEach(async ({ page }) => {
  await page.addInitScript(() => {
    (window as unknown as { __postapadE2E: boolean }).__postapadE2E = true;
  });
  await page.goto("/");
  await page.waitForFunction(() => "__postapadEditor" in window && "__postapadTest" in window);
  await page.getByTestId("new-note").click();
  await expect(content(page)).toHaveAttribute("contenteditable", "true");
});

const SOURCE = "```js\nconst a = 'x'; // note\n```\n\n> ```py\n> def f(): return 1\n> ```\n";

test("fenced code blocks are coloured in every mode, also in quotes, and the text is unchanged", async ({
  page,
}) => {
  await content(page).click();
  await page.evaluate(
    (t) => (window as unknown as { __postapadEditor: EditorHook }).__postapadEditor.setValue(t),
    SOURCE,
  );
  for (const mode of ["markdown", "formatted", "full"] as const) {
    await page.getByTestId(`mode-${mode}`).click();
    await expect(content(page).locator(".hl-keyword", { hasText: "const" })).toHaveCount(1);
    await expect(content(page).locator(".hl-string", { hasText: "'x'" })).toHaveCount(1);
    await expect(content(page).locator(".hl-comment")).toHaveCount(1);
    await expect(content(page).locator(".hl-keyword", { hasText: "def" })).toHaveCount(1);
    const color = await content(page)
      .locator(".hl-keyword", { hasText: "const" })
      .evaluate((el) => getComputedStyle(el).color);
    const plain = await content(page).evaluate((el) => getComputedStyle(el).color);
    expect(color).not.toBe(plain);
    const v = await page.evaluate(() =>
      (window as unknown as { __postapadEditor: EditorHook }).__postapadEditor.getValue(),
    );
    expect(v).toBe(SOURCE);
  }
});

test("a fence with no or an unknown language stays plain", async ({ page }) => {
  await page.evaluate(
    (t) => (window as unknown as { __postapadEditor: EditorHook }).__postapadEditor.setValue(t),
    "```\nconst a\n```\n\n```klingon\nconst b\n```\n",
  );
  await page.getByTestId("mode-formatted").click();
  await expect(content(page)).toContainText("const b");
  await expect(content(page).locator("[class*='hl-']")).toHaveCount(0);
});

test("a code note with a language is coloured and explained; the badge turns it off", async ({
  page,
}) => {
  await content(page).click();
  await page.keyboard.type("let n = 1;");

  // The menu item explains itself.
  await page.getByTestId("menu-notes").click();
  const item = page.getByTestId("cmd-note.code");
  await expect(item).toContainText(
    "Treat the whole note as source code: monospace, no Markdown, no labels or links",
  );
  await page.keyboard.press("Escape");

  // The properties panel: description and language picker.
  await page.getByTestId("properties-toggle").click();
  const panel = page.getByTestId("properties-panel");
  await expect(panel).toContainText("monospace, no Markdown, no labels or links");
  await panel.getByTestId("prop-code").selectOption("javascript");
  await expect.poll(() => stored(page)).toMatch(/^code: javascript$/m);
  await expect(page.getByTestId("code-badge")).toContainText("Code note · JavaScript");
  await expect(content(page).locator(".hl-keyword", { hasText: "let" })).toHaveCount(1);
  expect(await stored(page)).toMatch(/let n = 1;$/);

  // Fences are not read inside a code note (the whole body is code).
  await panel.getByTestId("prop-code").selectOption("true");
  await expect(page.getByTestId("code-badge")).toContainText("Code note · plain text");
  await expect(content(page).locator("[class*='hl-']")).toHaveCount(0);

  await panel.getByTestId("prop-code").selectOption("python");
  await expect(page.getByTestId("code-badge")).toContainText("Code note · Python");
  await page.getByTestId("code-badge-off").click();
  await expect.poll(() => stored(page)).not.toMatch(/^code:/m);
  await expect(page.getByTestId("code-badge")).toHaveCount(0);
  expect(await stored(page)).toMatch(/let n = 1;$/);
});

test("Korean typing inside a highlighted code block is exact (Chromium)", async ({
  page,
  browserName,
}) => {
  test.skip(browserName !== "chromium", "IME events are driven through the Chromium protocol");
  await page.evaluate(
    (t) => (window as unknown as { __postapadEditor: EditorHook }).__postapadEditor.setValue(t),
    '```js\nconst s = ""\n```\n',
  );
  await page.getByTestId("mode-formatted").click();
  const cdp = await page.context().newCDPSession(page);
  await content(page).click();
  await page.keyboard.press("ControlOrMeta+Home");
  await page.keyboard.press("ArrowDown");
  await page.keyboard.press("End");
  await page.keyboard.press("ArrowLeft");
  for (const step of ["ㅎ", "하", "한", "한ㄱ", "한그", "한글"])
    await cdp.send("Input.imeSetComposition", {
      text: step,
      selectionStart: step.length,
      selectionEnd: step.length,
    });
  await cdp.send("Input.insertText", { text: "한글" });
  const v = await page.evaluate(() =>
    (window as unknown as { __postapadEditor: EditorHook }).__postapadEditor.getValue(),
  );
  expect(v).toBe('```js\nconst s = "한글"\n```\n');
  await expect(content(page).locator(".hl-string", { hasText: "한글" })).toHaveCount(1);
});
