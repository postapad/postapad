import type { Page } from "@playwright/test";
import { expect, stampsOff, test } from "./fixtures";

// Full WYSIWYG mode, smoke level: every Markdown marker hidden wherever the caret is, the stored text unchanged by
// any mode switch (CRLF and mixed line endings included), keystrokes giving the same text as in Markdown mode,
// checkbox and table-cell edits as minimal changes, the View menu entry, and IME composition next to hidden marks.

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
const type = (page: Page, text: string) => page.keyboard.type(text, { delay: 30 });

test.beforeEach(async ({ page }) => {
  await stampsOff(page);
  await page.addInitScript(() => {
    (window as unknown as { __postapadE2E: boolean }).__postapadE2E = true;
  });
  await page.goto("/");
  await expect(content(page)).toBeVisible();
  await page.waitForFunction(() => "__postapadEditor" in window);
  await page.getByTestId("new-note").click();
  await expect(content(page)).toHaveAttribute("contenteditable", "true");
  await page.getByTestId("mode-full").click();
  await expect(page.locator(".cm-full")).toHaveCount(1);
});

test("markers stay hidden wherever the caret is; mode switches never change the stored text", async ({
  page,
}) => {
  const text =
    "# 제목\r\n\r\n**굵게** *기울임* ~~취소~~ `code` [링크](https://e.com)\r\n- [x] 완료\r\n> 인용\r\n\r\n" +
    "| a | b |\r\n| - | - |\r\n| 1 | 2 |\r\n\r\n```\r\nraw **x**\r\n```\r\nmixed\nend\r";
  await setValue(page, text);
  await expect(page.getByTestId("mode-full")).toHaveAttribute("aria-pressed", "true");
  const line = page.locator(".cm-line", { hasText: "굵게" });
  await content(page).click();
  await select(page, 9); // inside **굵게**: Formatted mode would show the markers here
  await expect(line).toHaveText("굵게 기울임 취소 code 링크");
  await expect(page.locator(".cm-line", { hasText: "제목" })).toHaveText("제목");
  await expect(page.locator(".cm-full-table")).toHaveCount(1);
  for (const mode of ["markdown", "formatted", "full", "markdown", "full"]) {
    await page.getByTestId(`mode-${mode}`).click();
    await expect(page.getByTestId(`mode-${mode}`)).toHaveAttribute("aria-pressed", "true");
    expect(await value(page)).toBe(text);
  }
  // The mode is remembered.
  await page.reload();
  await expect(page.getByTestId("mode-full")).toHaveAttribute("aria-pressed", "true");
  await expect(page.locator(".cm-full")).toHaveCount(1);
});

test("the same keystrokes give the same text in full and Markdown mode", async ({ page }) => {
  const script = async () => {
    await content(page).click();
    await type(page, "## 할 일");
    await page.keyboard.press("Enter");
    await type(page, "1. 첫째");
    await page.keyboard.press("Enter");
    await type(page, "둘째 ");
    await page.keyboard.press("ControlOrMeta+b");
    await type(page, "굵게");
    await page.keyboard.press("End");
    await page.keyboard.press("Enter");
    await page.keyboard.press("Enter");
    await type(page, "- [ ] 체크");
    await page.keyboard.press("Enter");
    await type(page, "다음");
    return value(page);
  };
  const full = await script();
  await setValue(page, "");
  await page.getByTestId("mode-markdown").click();
  const markdown = await script();
  expect(full).toBe(markdown);
  expect(full).toBe("## 할 일\n1. 첫째\n2. 둘째 **굵게**\n- [ ] 체크\n- [ ] 다음");
});

test("a checkbox click and a table cell edit change only their own characters", async ({
  page,
}) => {
  const text = "- [ ] 우유\r\n\r\n| 이름 | 수량 |\r\n|:--|--:|\r\n| 사과 |  3 |\r\n";
  await setValue(page, text);
  await page.locator(".cm-md-task input").click();
  expect(await value(page)).toBe(text.replace("[ ]", "[x]"));
  const cell = page.locator('.cm-full-cell[data-row="1"][data-col="1"]');
  await cell.click();
  await page.keyboard.press("End");
  await type(page, "0|");
  await page.keyboard.press("Enter");
  await expect
    .poll(() => value(page))
    .toBe("- [x] 우유\r\n\r\n| 이름 | 수량 |\r\n|:--|--:|\r\n| 사과 |  30\\| |\r\n");
  // One undo step per edit.
  await page.getByRole("menuitem", { name: "Edit" }).click();
  await page.getByRole("menuitem", { name: /^Undo/ }).click();
  expect(await value(page)).toBe(text.replace("[ ]", "[x]"));
});

test("the View menu turns full mode on and off", async ({ page }) => {
  await page.getByRole("menuitem", { name: "View" }).click();
  await page.getByRole("menuitemcheckbox", { name: /Rich text view/ }).click();
  await expect(page.getByTestId("mode-formatted")).toHaveAttribute("aria-pressed", "true");
  await expect(page.locator(".cm-full")).toHaveCount(0);
  await page.getByRole("menuitem", { name: "View" }).click();
  await page.getByRole("menuitemcheckbox", { name: /Rich text view/ }).click();
  await expect(page.getByTestId("mode-full")).toHaveAttribute("aria-pressed", "true");
  await expect(page.locator(".cm-full")).toHaveCount(1);
});

test("real IME composition next to hidden marks (Chromium): no lost or doubled Hangul", async ({
  page,
  browserName,
}) => {
  test.skip(
    browserName !== "chromium",
    "IME events are driven through the Chromium DevTools protocol",
  );
  const cdp = await page.context().newCDPSession(page);
  await setValue(page, "**굵게** 다음\r\n- [ ] 할 일\r\n");
  await content(page).click();
  await select(page, 9); // end of the first line, after the hidden closing marker
  for (const step of ["ㅎ", "하", "한", "한ㄱ", "한그", "한글"])
    await cdp.send("Input.imeSetComposition", {
      text: step,
      selectionStart: step.length,
      selectionEnd: step.length,
    });
  await cdp.send("Input.insertText", { text: "한글" });
  await expect.poll(() => value(page)).toBe("**굵게** 다음한글\r\n- [ ] 할 일\r\n");
  // In a task item, after its checkbox widget.
  await select(page, 21);
  for (const step of ["ㅁ", "메", "멤", "메모"])
    await cdp.send("Input.imeSetComposition", {
      text: step,
      selectionStart: step.length,
      selectionEnd: step.length,
    });
  await cdp.send("Input.insertText", { text: "메모" });
  await expect.poll(() => value(page)).toBe("**굵게** 다음한글\r\n- [ ] 할 일메모\r\n");
  await expect(page.locator(".cm-md-task input")).toHaveCount(1);
});

test("while a composition is active the view is only mapped; it is redrawn after the commit (simulated events)", async ({
  page,
}) => {
  await content(page).click();
  const fire = (type: "compositionstart" | "compositionend") =>
    page.evaluate(
      (t) =>
        document
          .querySelector(".editor-host .cm-content")!
          .dispatchEvent(new CompositionEvent(t, { bubbles: true, data: "" })),
      type,
    );
  await fire("compositionstart");
  await type(page, "**굵게**");
  // Not redrawn mid-composition: the markers just typed are still drawn as text.
  await expect(page.locator(".cm-line").last()).toHaveText("**굵게**");
  await fire("compositionend");
  await expect(page.locator(".cm-line").last()).toHaveText("굵게");
  expect(await value(page)).toBe("**굵게**");
});
