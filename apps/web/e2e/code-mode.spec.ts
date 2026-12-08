// Whole-note code mode (frontmatter `code`): the palette toggle writes and removes the key, the editor draws plain
// monospace text in every mode, Enter and the format chords do nothing Markdown, and Korean typing and IME
// composition stay exact.
import type { Page } from "@playwright/test";
import { expect, test } from "./fixtures";

interface EditorHook {
  getValue(): string;
}
interface NotesHook {
  ids(): string[];
  text(id: string): Promise<string>;
}
const body = (page: Page) =>
  page.evaluate(() =>
    (window as unknown as { __postapadEditor: EditorHook }).__postapadEditor.getValue(),
  );
const stored = (page: Page) =>
  page.evaluate(async () => {
    const h = (window as unknown as { __postapadTest: NotesHook }).__postapadTest;
    return h.text(h.ids()[0]!);
  });
const content = (page: Page) => page.locator(".editor-host .cm-content");
const type = (page: Page, text: string) => page.keyboard.type(text, { delay: 30 });
const runPalette = async (page: Page, query: string) => {
  await page.keyboard.press("Control+Shift+P");
  const box = page.getByRole("dialog", { name: "Command palette" }).getByRole("combobox");
  await box.fill(query);
  await page.keyboard.press("Enter");
};
const family = (page: Page) => content(page).evaluate((el) => getComputedStyle(el).fontFamily);

test.beforeEach(async ({ page }) => {
  await page.addInitScript(() => {
    (window as unknown as { __postapadE2E: boolean }).__postapadE2E = true;
  });
  await page.goto("/");
  await expect(content(page)).toBeVisible();
  await page.waitForFunction(() => "__postapadEditor" in window && "__postapadTest" in window);
  await page.getByTestId("new-note").click();
  await expect(content(page)).toHaveAttribute("contenteditable", "true");
});

test("toggle writes and removes `code`, shows monospace, and Markdown does nothing", async ({
  page,
}) => {
  const normalFamily = await family(page);
  await content(page).click();
  await type(page, "- a");
  await page.keyboard.press("Enter");
  await type(page, "b 한글");
  expect(await body(page)).toBe("- a\n- b 한글"); // normal note: the list continues

  await runPalette(page, "Code note");
  await expect.poll(() => stored(page)).toMatch(/^code: true$/m);
  await expect(page.locator(".cm-editor.cm-code-mode")).toHaveCount(1);
  await expect(page.getByTestId("fmt-bold")).toBeDisabled(); // no formats in a code note
  expect(await family(page)).not.toBe(normalFamily);
  expect(await body(page)).toBe("- a\n- b 한글"); // body untouched

  await content(page).click();
  await page.keyboard.press("ControlOrMeta+End");
  await page.keyboard.press("Enter");
  await type(page, "* x 가나");
  await page.keyboard.press("ControlOrMeta+b");
  expect(await body(page)).toBe("- a\n- b 한글\n* x 가나"); // no continuation, no bold

  for (const mode of ["formatted", "full"] as const) {
    await page.getByTestId(`mode-${mode}`).click();
    await expect(page.locator(".cm-editor.cm-code-mode")).toHaveCount(1);
    await expect(page.locator(".cm-md-bullet, .cm-full-block, .cm-md-strong")).toHaveCount(0);
    expect(await body(page)).toBe("- a\n- b 한글\n* x 가나");
  }
  await page.getByTestId("mode-markdown").click();

  await runPalette(page, "Code note");
  await expect.poll(() => stored(page)).not.toMatch(/^code:/m);
  await expect(page.locator(".cm-editor.cm-code-mode")).toHaveCount(0);
  await expect(page.getByTestId("fmt-bold")).toBeEnabled();
  expect(await body(page)).toBe("- a\n- b 한글\n* x 가나");
});

test("Korean IME composition in a code note is exact (Chromium)", async ({ page, browserName }) => {
  test.skip(browserName !== "chromium", "IME events are driven through the Chromium protocol");
  await runPalette(page, "Code note");
  await expect(page.locator(".cm-editor.cm-code-mode")).toHaveCount(1);
  const cdp = await page.context().newCDPSession(page);
  await content(page).click();
  await type(page, "# ");
  for (const step of ["ㅎ", "하", "한", "한ㄱ", "한그", "한글"])
    await cdp.send("Input.imeSetComposition", {
      text: step,
      selectionStart: step.length,
      selectionEnd: step.length,
    });
  await cdp.send("Input.insertText", { text: "한글" });
  expect(await body(page)).toBe("# 한글");
  await page.keyboard.press("Enter");
  await type(page, "끝");
  expect(await body(page)).toBe("# 한글\n끝");
});

test("Tab indents whole lines in a code note, Shift+Tab outdents, Esc then Tab leaves", async ({
  page,
}) => {
  await runPalette(page, "Code note");
  await expect(page.locator(".cm-editor.cm-code-mode")).toHaveCount(1);
  await content(page).click();
  await type(page, "- a");
  await page.keyboard.press("Enter");
  await type(page, "b");
  await page.keyboard.press("Home");
  await page.keyboard.press("Tab");
  expect(await body(page)).toBe("- a\n  b"); // the line is indented, not spaces at the caret
  await page.keyboard.press("ArrowLeft");
  await page.keyboard.press("Tab");
  expect(await body(page)).toBe("- a\n    b");
  await page.keyboard.press("Shift+Tab");
  expect(await body(page)).toBe("- a\n  b");
  await page.keyboard.press("Escape");
  await page.keyboard.press("Tab");
  expect(await body(page)).toBe("- a\n  b"); // Esc then Tab moved focus instead
});
