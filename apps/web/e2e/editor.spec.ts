import type { Page } from "@playwright/test";
import { expect, stampsOff, test } from "./fixtures";

// The test hook exposes the exact stored text (line-ending bytes are invisible in the DOM).
interface Hook {
  getValue(): string;
  setValue(text: string): void;
  getMode(): string;
  setSelection(from: number, to?: number): void;
}

const value = (page: Page) =>
  page.evaluate(() =>
    (window as unknown as { __postapadEditor: Hook }).__postapadEditor.getValue(),
  );
const setValue = (page: Page, text: string) =>
  page.evaluate(
    (t) => (window as unknown as { __postapadEditor: Hook }).__postapadEditor.setValue(t),
    text,
  );
const select = (page: Page, from: number, to = from) =>
  page.evaluate(
    ([f, t]) =>
      (window as unknown as { __postapadEditor: Hook }).__postapadEditor.setSelection(f!, t),
    [from, to],
  );

const content = (page: Page) => page.locator(".editor-host .cm-content");

// Playwright sends non-ASCII text as insertText. WebKit on Windows misplaces the first character of an empty
// document when those arrive with no delay at all, so type at a (still fast) human-like pace.
const type = (page: Page, text: string) => page.keyboard.type(text, { delay: 30 });

test.beforeEach(async ({ page }) => {
  await stampsOff(page);
  await page.addInitScript(() => {
    (window as unknown as { __postapadE2E: boolean }).__postapadE2E = true;
  });
  await page.goto("/");
  await expect(content(page)).toBeVisible();
  await page.waitForFunction(() => "__postapadEditor" in window);
  // The editor is bound to stored notes: open a fresh note to type into.
  await page.getByTestId("new-note").click();
  await expect(content(page)).toHaveAttribute("contenteditable", "true");
});

test("CodeMirror styles load under the CSP (constructable stylesheet, no inline <style>)", async ({
  page,
}) => {
  const info = await page.evaluate(() => ({
    display: getComputedStyle(document.querySelector(".cm-editor")!).display,
    inlineStyles: document.querySelectorAll("style").length,
    adopted: document.adoptedStyleSheets.length,
  }));
  expect(info.display).toBe("flex"); // from CodeMirror's base theme
  expect(info.inlineStyles).toBe(0);
  expect(info.adopted).toBeGreaterThan(0);
});

test("typing text, Korean included, is stored exactly; lists continue on Enter", async ({
  page,
}) => {
  await content(page).click();
  await type(page, "Hello 안녕하세요");
  await page.keyboard.press("Enter");
  await type(page, "- 우유");
  await page.keyboard.press("Enter");
  await type(page, "계란");
  await page.keyboard.press("Enter");
  await page.keyboard.press("Enter"); // empty item ends the list
  await type(page, "끝");
  expect(await value(page)).toBe("Hello 안녕하세요\n- 우유\n- 계란\n끝");
});

test("bold toggles with the shortcut and the toolbar, one undo step each", async ({ page }) => {
  await content(page).click();
  await type(page, "오늘 회의 메모");
  await select(page, 3, 5);
  await page.keyboard.press("ControlOrMeta+b");
  expect(await value(page)).toBe("오늘 **회의** 메모");
  await page.keyboard.press("ControlOrMeta+z");
  expect(await value(page)).toBe("오늘 회의 메모");
  // Redo with the chord the Edit menu shows (Ctrl+Shift+Z on Windows too), then undo again.
  await page.keyboard.press("ControlOrMeta+Shift+KeyZ"); // KeyZ: key "Z" as a real keyboard sends
  expect(await value(page)).toBe("오늘 **회의** 메모");
  await page.keyboard.press("ControlOrMeta+z");
  expect(await value(page)).toBe("오늘 회의 메모");
  await select(page, 3, 5);
  await page.getByTestId("fmt-bold").click();
  expect(await value(page)).toBe("오늘 **회의** 메모");
  await expect(page.getByTestId("fmt-bold")).toHaveAttribute("aria-pressed", "true");
  await page.getByTestId("fmt-bold").click();
  expect(await value(page)).toBe("오늘 회의 메모");
});

test("a checklist box click flips exactly one character and undoes in one step", async ({
  page,
}) => {
  await setValue(page, "- [ ] 우유\r\n- [ ] 계란\r\n");
  // The editor has the focus and a new document starts with the caret on line 1, whose marker is then shown
  // as text (live preview): put the caret after the list so both lines show their box.
  await select(page, 99);
  const boxes = page.locator(".cm-md-task input");
  await expect(boxes).toHaveCount(2);
  await boxes.nth(1).click();
  expect(await value(page)).toBe("- [ ] 우유\r\n- [x] 계란\r\n");
  await expect(page.locator(".cm-md-task input").nth(1)).toBeChecked();
  await page.getByRole("menuitem", { name: "Edit" }).click();
  await page.getByRole("menuitem", { name: /^Undo/ }).click();
  expect(await value(page)).toBe("- [ ] 우유\r\n- [ ] 계란\r\n");
});

test("switching Markdown / Formatted never changes the stored text", async ({ page }) => {
  const text =
    "# 제목\r\n\r\n**굵게** *기울임* ~~취소~~ `code`\r\n- [x] 완료\r\n> 인용\r\n---\r\n```\r\nraw **x**\r\n```\r\nmixed\nend\r";
  await setValue(page, text);
  await expect(page.locator(".cm-formatted")).toHaveCount(1);
  await page.getByTestId("mode-markdown").click();
  await expect(page.locator(".cm-formatted")).toHaveCount(0);
  await expect(page.getByTestId("mode-markdown")).toHaveAttribute("aria-pressed", "true");
  expect(await value(page)).toBe(text);
  await page.getByTestId("mode-formatted").click();
  await expect(page.locator(".cm-formatted")).toHaveCount(1);
  expect(await value(page)).toBe(text);
  // The mode is remembered.
  await page.reload();
  await expect(page.getByTestId("mode-formatted")).toHaveAttribute("aria-pressed", "true");
});

test("the same keystrokes give the same text in both modes", async ({ page }) => {
  const script = async () => {
    await content(page).click();
    await type(page, "## 할 일");
    await page.keyboard.press("Enter");
    await type(page, "1. 첫째");
    await page.keyboard.press("Enter");
    await type(page, "둘째 **굵게**");
    await page.keyboard.press("Enter");
    await page.keyboard.press("Enter");
    await type(page, "- [ ] 체크");
    await page.keyboard.press("Enter");
    await type(page, "다음");
    return value(page);
  };
  const formatted = await script();
  await setValue(page, "");
  await page.getByTestId("mode-markdown").click();
  const markdown = await script();
  expect(markdown).toBe(formatted);
  // The second Enter on the empty "3. " item ends the list; the next text goes on that now empty line.
  expect(formatted).toBe("## 할 일\n1. 첫째\n2. 둘째 **굵게**\n- [ ] 체크\n- [ ] 다음");
});

test("Tab indents a list item; Esc then Tab leaves the editor", async ({ page }) => {
  await content(page).click();
  await type(page, "- a");
  await page.keyboard.press("Tab");
  expect(await value(page)).toBe("  - a");
  await page.keyboard.press("Shift+Tab");
  expect(await value(page)).toBe("- a");
  await page.keyboard.press("Escape");
  await page.keyboard.press("Tab");
  expect(await value(page)).toBe("- a");
  await expect(content(page)).not.toBeFocused();
});

test("Ctrl/Cmd+/ in the editor opens the shortcut help (no comment toggle)", async ({ page }) => {
  await content(page).click();
  await type(page, "text");
  await page.keyboard.press("ControlOrMeta+/");
  await expect(page.getByTestId("shortcuts-dialog")).toBeVisible();
  await expect(page.getByTestId("shortcuts-dialog")).toContainText("Bold");
  // The keys inside a WYSIWYG table cell are listed too.
  await expect(page.getByTestId("shortcuts-tables")).toContainText("Leave the table");
  await expect(page.getByTestId("shortcuts-tables")).toContainText("Shift+Down");
  expect(await value(page)).toBe("text");
});

test("typing ? in the editor inserts it and does not open the help", async ({ page }) => {
  await content(page).click();
  await type(page, "why?");
  expect(await value(page)).toBe("why?");
  await expect(page.getByTestId("shortcuts-dialog")).toBeHidden();
});

test("a format command during a composition waits for the commit (simulated events)", async ({
  page,
}) => {
  await content(page).click();
  await type(page, "abc");
  await select(page, 0, 3);
  await page.evaluate(() =>
    document
      .querySelector(".editor-host .cm-content")!
      .dispatchEvent(new CompositionEvent("compositionstart", { bubbles: true, data: "" })),
  );
  await page.keyboard.press("ControlOrMeta+b");
  // Not applied while composing...
  expect(await value(page)).toBe("abc");
  // ...but after the commit (compositionend, or the 300 ms blur/focus fallback).
  await page.evaluate(() =>
    document
      .querySelector(".editor-host .cm-content")!
      .dispatchEvent(new CompositionEvent("compositionend", { bubbles: true, data: "" })),
  );
  await expect.poll(() => value(page)).toBe("**abc**");
});

test("real IME composition (Chromium): no lost or doubled Hangul, bold waits for the commit", async ({
  page,
  browserName,
}) => {
  test.skip(
    browserName !== "chromium",
    "IME events are driven through the Chromium DevTools protocol",
  );
  const cdp = await page.context().newCDPSession(page);
  await content(page).click();
  await type(page, "**굵게** 다음 ");
  // Compose "한글" next to a rendered element: decorations must not disturb it.
  for (const step of ["ㅎ", "하", "한", "한ㄱ", "한그", "한글"])
    await cdp.send("Input.imeSetComposition", {
      text: step,
      selectionStart: step.length,
      selectionEnd: step.length,
    });
  await cdp.send("Input.insertText", { text: "한글" });
  expect(await value(page)).toBe("**굵게** 다음 한글");
  // Start another composition and press the Bold button mid-composition.
  await cdp.send("Input.imeSetComposition", { text: "회", selectionStart: 1, selectionEnd: 1 });
  await page.getByTestId("fmt-bold").click();
  // Committed first ("회" kept exactly once), then the command runs at the caret after it: an empty bold pair.
  await expect.poll(() => value(page)).toBe("**굵게** 다음 한글회****");
});

test("select all, then typing over several lines leaves exactly the typed text", async ({
  page,
}) => {
  await content(page).click();
  await type(page, "abc");
  await page.keyboard.press("Enter");
  await type(page, "def");
  expect(await value(page)).toBe("abc\ndef");
  await page.keyboard.press("ControlOrMeta+a");
  await page.keyboard.press("x");
  await expect.poll(() => value(page)).toBe("x");
  await type(page, "yz"); // the caret is after the typed text
  expect(await value(page)).toBe("xyz");
  await page.keyboard.press("ControlOrMeta+z");
  await expect.poll(() => value(page)).toBe("abc\ndef");
});

test("real IME (Chromium): a format chord pressed mid-syllable runs after the commit, Hangul kept once", async ({
  page,
  browserName,
}) => {
  test.skip(
    browserName !== "chromium",
    "IME events are driven through the Chromium DevTools protocol",
  );
  const cdp = await page.context().newCDPSession(page);
  await content(page).click();
  await type(page, "abc ");
  await cdp.send("Input.imeSetComposition", { text: "하", selectionStart: 1, selectionEnd: 1 });
  await cdp.send("Input.imeSetComposition", { text: "한", selectionStart: 1, selectionEnd: 1 });
  await page.keyboard.press("ControlOrMeta+b");
  // Committed (by the IME, or the blur/focus fallback) and then bold at the caret after it: never dropped.
  await expect.poll(() => value(page)).toBe("abc 한****");
});

test("the first click into the unfocused Formatted view places the caret where it was pressed", async ({
  page,
}) => {
  expect(
    await page.evaluate(() =>
      (window as unknown as { __postapadEditor: Hook }).__postapadEditor.getMode(),
    ),
  ).toBe("formatted");
  await setValue(page, "Intro line\n\n## Sub heading\n\nSome **bold** text\n\ntail");
  await page.evaluate(() => (document.activeElement as HTMLElement | null)?.blur());
  const selection = () =>
    page.evaluate(() =>
      (
        window as unknown as { __postapadEditor: { getSelection(): { from: number; to: number } } }
      ).__postapadEditor.getSelection(),
    );
  for (const target of ["Sub heading", "Some"]) {
    await page.evaluate(() => (document.activeElement as HTMLElement | null)?.blur());
    const box = (await content(page).locator(".cm-line", { hasText: target }).boundingBox())!;
    // A real click moves the pointer a little while the button is down; the focus change in between reveals the
    // line's markers, which must not turn the click into a selection or move it elsewhere. The pointer moves
    // vertically only: a sideways move could cross the middle of a glyph and select it in any layout.
    await page.mouse.move(box.x + 30, box.y + box.height / 2);
    await page.mouse.down();
    await page.mouse.move(box.x + 30, box.y + box.height / 2 + 2, { steps: 3 });
    await page.mouse.up();
    await expect(content(page)).toBeFocused();
    const first = await selection();
    expect(first.from).toBe(first.to);
    // The same spot clicked again in the now focused editor gives the same line.
    await page.mouse.click(box.x + 30, box.y + box.height / 2);
    const text = await value(page);
    const lineOf = (p: number) => text.slice(0, p).split("\n").length;
    expect(lineOf(first.from)).toBe(lineOf((await selection()).from));
    expect(text.split("\n")[lineOf(first.from) - 1]).toContain(target);
  }
});
