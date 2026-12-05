import type { Page } from "@playwright/test";
import { expect, test } from "./fixtures";

// Full-mode edit rules with real keystrokes (Chromium and WebKit): typed punctuation that would become syntax is
// stored escaped while shortcuts work, Backspace removes a block prefix or the last letter of bold text without
// exposing its markers, typing at the end of bold continues it, and Ctrl/Cmd+B there leaves it. CRLF is kept.

interface Hook {
  getValue(): string;
  setValue(text: string): void;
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
const select = (page: Page, at: number) =>
  page.evaluate(
    (p) => (window as unknown as { __postapadEditor: Hook }).__postapadEditor.setSelection(p),
    at,
  );
const content = (page: Page) => page.locator(".editor-host .cm-content");
const type = (page: Page, text: string) => page.keyboard.type(text, { delay: 30 });

test.beforeEach(async ({ page }) => {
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

test("typed punctuation is escaped only where it would become syntax; shortcuts still work", async ({
  page,
}) => {
  await content(page).click();
  await type(page, "- 2 * 3 = 6, a*b*c");
  await page.keyboard.press("Enter");
  await type(page, "x");
  await page.keyboard.press("Enter");
  await page.keyboard.press("Enter"); // the empty item ends the list
  await type(page, ">5 [x1] ---");
  await expect.poll(() => value(page)).toBe("- 2 * 3 = 6, a*b*c\n- x\n\\>5 [x1] ---");
  // The escape is hidden in full mode.
  await expect(page.locator(".cm-line").last()).toHaveText(">5 [x1] ---");
});

test("Backspace removes a block prefix, and deletes bold text without exposing its markers (CRLF kept)", async ({
  page,
}) => {
  await setValue(page, "## 제목\r\n**굵게** 끝\r\n");
  await content(page).click();
  await select(page, 3);
  await page.keyboard.press("Backspace");
  await expect.poll(() => value(page)).toBe("제목\r\n**굵게** 끝\r\n");
  await select(page, 9); // after the bold: the caret goes to the end of its text
  await page.keyboard.press("Backspace");
  await page.keyboard.press("Backspace");
  await expect.poll(() => value(page)).toBe("제목\r\n 끝\r\n");
});

test("typing at the end of bold continues it; Ctrl/Cmd+B there leaves it", async ({ page }) => {
  await setValue(page, "**굵게** 끝");
  await content(page).click();
  await select(page, 6);
  await type(page, "체");
  await expect.poll(() => value(page)).toBe("**굵게체** 끝");
  await expect(page.getByTestId("fmt-bold")).toHaveAttribute("aria-pressed", "true");
  await page.keyboard.press("ControlOrMeta+b");
  await expect(page.getByTestId("fmt-bold")).toHaveAttribute("aria-pressed", "false");
  await type(page, "x");
  await expect.poll(() => value(page)).toBe("**굵게체**x 끝");
  // Right after the bold the button is off; turning it on goes back inside without changing the text.
  await page.keyboard.press("Backspace");
  await expect.poll(() => value(page)).toBe("**굵게체** 끝");
  await expect(page.getByTestId("fmt-bold")).toHaveAttribute("aria-pressed", "false");
  await page.getByTestId("fmt-bold").click();
  await expect(page.getByTestId("fmt-bold")).toHaveAttribute("aria-pressed", "true");
  await type(page, "y");
  await expect.poll(() => value(page)).toBe("**굵게체y** 끝");
});

test("deleting a link's text removes the whole link; deleting the space between two bolds joins them", async ({
  page,
}) => {
  await setValue(page, "앞 [링크](https://e.com) 뒤\n**a** **b**");
  await content(page).click();
  await select(page, 5); // end of the link text: the caret goes after the hidden destination
  await page.keyboard.press("Backspace");
  await page.keyboard.press("Backspace");
  await expect.poll(() => value(page)).toBe("앞  뒤\n**a** **b**");
  await select(page, 13); // before "b"
  await page.keyboard.press("Backspace");
  await expect.poll(() => value(page)).toBe("앞  뒤\n**ab**");
});
