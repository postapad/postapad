import type { CDPSession, Page } from "@playwright/test";
import { expect, test } from "./fixtures";

// Code fences typed with real keystrokes in rich text mode (Chromium): ``` Enter closes the block, a closing fence
// typed above the inserted one joins it (one undo brings the typed run back), a fence left undecided is stored
// escaped, and a Korean info string composed through the IME is committed once before Enter closes the block.

interface Hook {
  getValue(): string;
  setValue(text: string): void;
  setSelection(from: number, to?: number): void;
}
const hook = "__postapadEditor";
const value = (page: Page) =>
  page.evaluate((h) => (window as unknown as Record<string, Hook>)[h]!.getValue(), hook);
const setValue = (page: Page, text: string) =>
  page.evaluate(
    ([h, t]) => (window as unknown as Record<string, Hook>)[h!]!.setValue(t!),
    [hook, text],
  );
const select = (page: Page, at: number) =>
  page.evaluate(
    ([h, p]) => (window as unknown as Record<string, Hook>)[h as string]!.setSelection(p as number),
    [hook, at] as const,
  );
const content = (page: Page) => page.locator(".editor-host .cm-content");
const type = (page: Page, text: string) => page.keyboard.type(text, { delay: 30 });

async function compose(cdp: CDPSession, steps: readonly string[]) {
  for (const step of steps)
    await cdp.send("Input.imeSetComposition", {
      text: step,
      selectionStart: step.length,
      selectionEnd: step.length,
    });
  await cdp.send("Input.insertText", { text: steps[steps.length - 1]! });
}

test.beforeEach(async ({ page, browserName }) => {
  test.skip(browserName !== "chromium", "IME events are driven through the Chromium protocol");
  await page.addInitScript(() => {
    (window as unknown as { __postapadE2E: boolean }).__postapadE2E = true;
  });
  await page.goto("/");
  await expect(content(page)).toBeVisible();
  await page.waitForFunction((h) => h in window, hook);
  await page.getByTestId("new-note").click();
  await expect(content(page)).toHaveAttribute("contenteditable", "true");
  await page.getByTestId("mode-full").click();
  await expect(page.locator(".cm-full")).toHaveCount(1);
});

test("``` Enter, code, ``` makes one closed code block, the caret below it; one undo brings the typed run back", async ({
  page,
}) => {
  await setValue(page, "앞 문단\n\n**굵게** 뒤\n");
  await content(page).click();
  await select(page, 5);
  await type(page, "```js");
  await page.keyboard.press("Enter");
  await expect.poll(() => value(page)).toBe("앞 문단\n```js\n\n```\n**굵게** 뒤\n");
  await type(page, "let a = 1;");
  await page.keyboard.press("Enter");
  await type(page, "```");
  await expect.poll(() => value(page)).toBe("앞 문단\n```js\nlet a = 1;\n```\n\n**굵게** 뒤\n");
  await expect(page.locator(".cm-md-codeblock-last")).toHaveCount(1);
  await expect(page.locator(".cm-line", { hasText: "굵게 뒤" })).toHaveCount(1); // still bold, markers hidden
  // The caret is on a new line below the block: what is typed next is outside it.
  await type(page, "다");
  await expect.poll(() => value(page)).toBe("앞 문단\n```js\nlet a = 1;\n```\n다\n**굵게** 뒤\n");
  // One undo removes the typed character, the next one brings the typed run back.
  await page.keyboard.press("ControlOrMeta+z");
  await expect.poll(() => value(page)).toBe("앞 문단\n```js\nlet a = 1;\n```\n\n**굵게** 뒤\n");
  await page.keyboard.press("ControlOrMeta+z");
  await expect.poll(() => value(page)).toBe("앞 문단\n```js\nlet a = 1;\n``\n```\n**굵게** 뒤\n");
});

test("undo then redo of the typed closing fence brings the block back with its new line", async ({
  page,
}) => {
  await setValue(page, "앞 문단\n\n**굵게** 뒤\n");
  await content(page).click();
  await select(page, 5);
  await type(page, "```js");
  await page.keyboard.press("Enter");
  await type(page, "let a = 1;");
  await page.keyboard.press("Enter");
  await type(page, "```");
  const closed = "앞 문단\n```js\nlet a = 1;\n```\n\n**굵게** 뒤\n";
  await expect.poll(() => value(page)).toBe(closed);
  await page.keyboard.press("ControlOrMeta+z");
  await expect.poll(() => value(page)).toBe("앞 문단\n```js\nlet a = 1;\n``\n```\n**굵게** 뒤\n");
  await page.keyboard.press("ControlOrMeta+Shift+Z");
  await expect.poll(() => value(page)).toBe(closed);
  await page.keyboard.press("ControlOrMeta+z");
  await page.keyboard.press("ControlOrMeta+y");
  await expect.poll(() => value(page)).toBe(closed);
});

test("a fence left undecided is stored escaped and drawn as backticks", async ({ page }) => {
  await setValue(page, "앞\n\n뒤 ``x``\n");
  await content(page).click();
  await select(page, 2);
  await type(page, "```");
  await page.keyboard.press("ArrowUp");
  await expect.poll(() => value(page)).toBe("앞\n\\`\\`\\`\n뒤 ``x``\n");
  await expect(page.locator(".cm-line").nth(1)).toHaveText("```");
});

test("a Korean info string composed on the fence line is committed once; Enter closes the block once", async ({
  page,
}) => {
  const cdp = await page.context().newCDPSession(page);
  await setValue(page, "앞\n");
  await content(page).click();
  await select(page, 2);
  await type(page, "```");
  await compose(cdp, ["ㅍ", "파", "파ㅇ", "파이", "파잇", "파이써", "파이썬"]);
  await expect.poll(() => value(page)).toBe("앞\n```파이썬");
  await page.keyboard.press("Enter");
  await expect.poll(() => value(page)).toBe("앞\n```파이썬\n\n```");
  await type(page, "print(1)");
  await expect.poll(() => value(page)).toBe("앞\n```파이썬\nprint(1)\n```");
});
