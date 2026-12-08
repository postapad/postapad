import type { Page } from "@playwright/test";
import { expect, stampsOff, test } from "./fixtures";

// Nested lists render at every level in Formatted mode, outside links open outside the app, Insert link (Mod+K) is
// one undo step, and clicking the empty editor with no note open starts a note.
interface Hook {
  getValue(): string;
  setValue(text: string): void;
  setSelection(from: number, to?: number): void;
}
const value = (page: Page) =>
  page.evaluate(() =>
    (window as unknown as { __postapadEditor: Hook }).__postapadEditor.getValue(),
  );
const select = (page: Page, from: number, to = from) =>
  page.evaluate(
    ([f, t]) =>
      (window as unknown as { __postapadEditor: Hook }).__postapadEditor.setSelection(f!, t),
    [from, to],
  );
const setValue = (page: Page, text: string) =>
  page.evaluate(
    (t) => (window as unknown as { __postapadEditor: Hook }).__postapadEditor.setValue(t),
    text,
  );
const content = (page: Page) => page.locator(".editor-host .cm-content");
const type = (page: Page, text: string) => page.keyboard.type(text, { delay: 20 });

test.beforeEach(async ({ page }) => {
  await stampsOff(page);
  await page.addInitScript(() => {
    (window as unknown as { __postapadE2E: boolean }).__postapadE2E = true;
    // Record outside links instead of opening tabs.
    (window as unknown as { __opened: string[] }).__opened = [];
    window.open = ((url: string) => {
      (window as unknown as { __opened: string[] }).__opened.push(url);
      return null;
    }) as typeof window.open;
  });
  await page.goto("/");
  await page.waitForFunction(() => "__postapadEditor" in window);
  await page.getByTestId("new-note").click();
  await expect(content(page)).toHaveAttribute("contenteditable", "true");
});

test("a third list level typed with Tab renders under bullets, numbers and checklists", async ({
  page,
}) => {
  await content(page).click();
  await type(page, "1. 하나");
  await page.keyboard.press("Enter");
  await page.keyboard.press("Tab");
  await page.keyboard.press("Backspace");
  await page.keyboard.press("Backspace");
  await page.keyboard.press("Backspace");
  await type(page, "- 둘");
  await page.keyboard.press("Enter");
  await page.keyboard.press("Tab");
  await type(page, "셋");
  await page.keyboard.press("Enter");
  await page.keyboard.press("Tab");
  await type(page, "[ ] 넷");
  expect(await value(page)).toBe("1. 하나\n   - 둘\n     - 셋\n       - [ ] 넷");
  await page.getByTestId("mode-markdown").focus(); // unfocused editor: everything renders
  await expect(page.locator(".editor-host .cm-md-olmark")).toHaveCount(1);
  await expect(page.locator(".editor-host .cm-md-bullet")).toHaveCount(2);
  await expect(page.locator(".editor-host .cm-md-task")).toHaveCount(1);
  // A list written with 2 spaces under "1." (CommonMark reads the third line as text) still draws every level, in
  // Formatted and WYSIWYG mode, and the text is untouched.
  const old = "1. 하나\n  1. 둘\n    1. 셋";
  await setValue(page, old);
  await page.getByTestId("mode-markdown").focus();
  await expect(page.locator(".editor-host .cm-md-olmark")).toHaveCount(3);
  await page.getByTestId("mode-full").click();
  await expect(page.locator(".editor-host .cm-md-olmark")).toHaveCount(3);
  expect(await value(page)).toBe(old);
});

test("outside links render, open outside the app on click, and Mod+K inserts a link as one undo step", async ({
  page,
}) => {
  await content(page).click();
  await type(page, "사이트 https://example.com/a 끝");
  // Select "사이트" and make it a link with Mod+K: the caret waits in the destination.
  await select(page, 0, 3);
  await page.keyboard.press("ControlOrMeta+k");
  await expect(page.getByRole("dialog").getByRole("combobox")).toBeHidden(); // not the palette
  await type(page, "https://example.org/b");
  expect(await value(page)).toBe("[사이트](https://example.org/b) https://example.com/a 끝");
  await page.keyboard.press("End");
  await page.getByTestId("mode-markdown").focus();
  const links = page.locator(".editor-host .cm-md-link");
  await expect(links).toHaveText(["사이트", "https://example.com/a"]);
  await links.first().click();
  await expect
    .poll(() => page.evaluate(() => (window as unknown as { __opened: string[] }).__opened))
    .toEqual(["https://example.org/b"]);
  expect(page.url()).not.toContain("example");
  expect(await value(page)).toBe("[사이트](https://example.org/b) https://example.com/a 끝");
  // One undo removes the typed address, the next one the link markers.
  await content(page).click();
  await select(page, 30);
  await page.keyboard.press("ControlOrMeta+z");
  await page.keyboard.press("ControlOrMeta+z");
  expect(await value(page)).toBe("사이트 https://example.com/a 끝");
  // At a caret Mod+K inserts an empty link; the command palette is Mod+Shift+P.
  await select(page, 0);
  await page.keyboard.press("ControlOrMeta+k");
  expect(await value(page)).toBe("[]()사이트 https://example.com/a 끝");
  await page.keyboard.press("ControlOrMeta+Shift+P");
  await expect(page.getByRole("dialog").getByRole("combobox")).toBeVisible();
  await page.keyboard.press("Escape");
  // WYSIWYG mode: a bare address is drawn as a link and a plain click opens it outside the app.
  await page.getByTestId("mode-full").click();
  await page.locator(".editor-host .cm-md-link", { hasText: "https://example.com/a" }).click();
  await expect
    .poll(() => page.evaluate(() => (window as unknown as { __opened: string[] }).__opened))
    .toEqual(["https://example.org/b", "https://example.com/a"]);
});

test("clicking the empty editor with no note open starts a note to type in", async ({ page }) => {
  await content(page).click();
  await type(page, "first");
  await page.reload();
  await page.waitForFunction(() => "__postapadEditor" in window);
  const placeholder = page.locator(".editor-host .cm-placeholder");
  test.skip((await placeholder.count()) === 0, "a note is reopened after reload");
  await expect(page.locator(".editor-wrap--hollow")).toHaveCount(0);
  await expect(placeholder).toHaveText("Start writing…");
  // The placeholder shows before the store is writable, and a click then does nothing yet. A note row is
  // draggable exactly when the store accepts writes.
  await expect(page.getByTestId("note-row").first()).toHaveAttribute("draggable", "true");
  await content(page).click(); // the placeholder itself takes no pointer events
  await expect(content(page)).toHaveAttribute("contenteditable", "true");
  await type(page, "바로 입력");
  await expect.poll(() => value(page)).toContain("바로 입력");
});
