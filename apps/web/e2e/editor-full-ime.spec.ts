import type { CDPSession, Page } from "@playwright/test";
import { expect, test } from "./fixtures";

// Full WYSIWYG mode and Korean IME (Chromium, real composition events through the DevTools protocol): composing
// right next to a hidden marker, inside a link's hidden destination edge, after an escape, inside a table cell and
// across a mode switch never drops or doubles a character, and every other byte (CRLF included) stays as stored.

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

async function compose(cdp: CDPSession, steps: readonly string[], commit: boolean) {
  for (const step of steps)
    await cdp.send("Input.imeSetComposition", {
      text: step,
      selectionStart: step.length,
      selectionEnd: step.length,
    });
  if (commit) await cdp.send("Input.insertText", { text: steps[steps.length - 1]! });
}
const HANGUL = ["ㅎ", "하", "한", "한ㄱ", "한그", "한글"] as const;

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

for (const c of [
  // [name, text, caret, where the composed text lands: bold / strike text continues (the caret goes inside the
  // hidden closing marker), a link text does not (the caret goes past the hidden destination)]
  ["after a hidden closing marker", "**굵게** 다음\r\n끝\r\n", 6, 4],
  ["before a hidden closing marker", "**굵게** 다음\r\n끝\r\n", 4, 4],
  ["at the end of a link text", "[링크](https://e.com) 끝\r\n", 3, 19],
  ["after an escape", "a\\*b 다음\r\n", 3, 3],
  ["after a strike in a quote", "> ~~취소~~ 끝\r\n", 8, 6],
] as const) {
  test(`composition ${c[0]}: no lost or doubled Hangul`, async ({ page }) => {
    const cdp = await page.context().newCDPSession(page);
    await setValue(page, c[1]);
    await content(page).click();
    await select(page, c[2]);
    await compose(cdp, HANGUL, true);
    await expect.poll(() => value(page)).toMatch(/한글/);
    expect(await value(page)).toBe(c[1].slice(0, c[3]) + "한글" + c[1].slice(c[3]));
  });
}

test("composition in a table cell reaches only that cell; CRLF kept", async ({ page }) => {
  const cdp = await page.context().newCDPSession(page);
  const text = "| 이름 | 수량 |\r\n|:--|--:|\r\n| 사과 |  3 |\r\n";
  await setValue(page, text);
  await page.locator('.cm-full-cell[data-row="1"][data-col="0"]').click();
  await page.keyboard.press("End");
  await compose(cdp, HANGUL, true);
  await page.keyboard.press("Enter");
  await expect.poll(() => value(page)).toBe(text.replace("사과", "사과한글"));
});

for (const [how, end] of [
  ["Tab", (page: Page) => page.keyboard.press("Tab")],
  [
    // A composing Escape belongs to the IME (the cell ignores it and keeps the focus); the commit ends it.
    "Escape and the commit",
    async (page: Page) => {
      await page.keyboard.press("Escape");
      await expect(page.locator(".cm-full-cell").nth(2)).toBeFocused();
      const cdp = await page.context().newCDPSession(page);
      await cdp.send("Input.insertText", { text: "한" });
    },
  ],
  ["a click outside the table", (page: Page) => content(page).click({ position: { x: 5, y: 5 } })],
  ["a mode switch", (page: Page) => page.getByTestId("mode-markdown").click()],
] as const) {
  test(`a cell composition ended by ${how} reaches the note once`, async ({ page }) => {
    const cdp = await page.context().newCDPSession(page);
    const text = "앞\r\n\r\n| 이름 | 수량 |\r\n|:--|--:|\r\n| 사과 |  3 |\r\n";
    await setValue(page, text);
    await page.locator('.cm-full-cell[data-row="1"][data-col="0"]').click();
    await page.keyboard.press("End");
    await compose(cdp, ["ㅎ", "하", "한"], false); // still composing
    await end(page);
    await expect.poll(() => value(page)).toBe(text.replace("사과", "사과한"));
    await page.waitForTimeout(100); // the committed text is not written a second time
    expect(await value(page)).toBe(text.replace("사과", "사과한"));
  });
}

test("a cell written while the page is hidden mid-composition gets the rest once", async ({
  page,
}) => {
  const cdp = await page.context().newCDPSession(page);
  const text = "| 이름 | 수량 |\r\n|:--|--:|\r\n| 사과 |  3 |\r\n";
  await setValue(page, text);
  const c = page.locator('.cm-full-cell[data-row="1"][data-col="0"]');
  await c.click();
  await page.keyboard.press("End");
  await compose(cdp, ["ㅎ", "하", "한"], false);
  // The page goes away (bfcache) mid-syllable: what the cell shows is written now.
  await page.evaluate(() =>
    window.dispatchEvent(new PageTransitionEvent("pagehide", { persisted: true })),
  );
  await expect.poll(() => value(page)).toBe(text.replace("사과", "사과한"));
  // Back on the page the composition goes on and commits.
  await compose(cdp, ["한ㄱ", "한그", "한글"], true);
  await expect.poll(() => value(page)).toBe(text.replace("사과", "사과한글"));
  await page.keyboard.press("Tab");
  await expect(c).toHaveText("사과한글");
  expect(await value(page)).toBe(text.replace("사과", "사과한글"));
});

test("a mode switch during a composition commits it once and keeps every byte", async ({
  page,
}) => {
  const cdp = await page.context().newCDPSession(page);
  const text = "**굵게** 다음\r\n- [ ] 할 일\r\n";
  await setValue(page, text);
  await content(page).click();
  await select(page, 9);
  await compose(cdp, HANGUL, false); // still composing
  await page.getByTestId("mode-markdown").click();
  await expect(page.getByTestId("mode-markdown")).toHaveAttribute("aria-pressed", "true");
  await expect.poll(() => value(page)).toBe("**굵게** 다음한글\r\n- [ ] 할 일\r\n");
  await page.getByTestId("mode-full").click();
  await expect(page.locator(".cm-full")).toHaveCount(1);
  expect(await value(page)).toBe("**굵게** 다음한글\r\n- [ ] 할 일\r\n");
});
