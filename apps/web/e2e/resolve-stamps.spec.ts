// Resolve stamps (docs/FORMAT.md 6.4): checking a box or resolving a label writes the time next to it, unchecking or
// reopening removes it, the views show it, and the setting turns the writing off.
import type { Page } from "@playwright/test";
import { expect, test } from "./fixtures";

interface Hook {
  getValue(): string;
  setValue(text: string): void;
  setSelection(from: number, to?: number): void;
  getSelection(): { from: number; to: number };
}
const ed = <T>(page: Page, fn: (h: Hook, a: unknown) => T, arg?: unknown) =>
  page.evaluate(
    ([src, a]) =>
      new Function("h", "a", `return (${src})(h, a)`)(
        (window as unknown as { __postapadEditor: Hook }).__postapadEditor,
        a,
      ) as T,
    [fn.toString(), arg] as [string, unknown],
  );
const value = (page: Page) => ed(page, (h) => h.getValue());
const setValue = (page: Page, text: string) => ed(page, (h, a) => h.setValue(a as string), text);
const select = (page: Page, from: number) => ed(page, (h, a) => h.setSelection(a as number), from);
/** Puts the caret at an offset and waits until the editor reports it there. */
const place = async (page: Page, at: number) => {
  await select(page, at);
  await expect.poll(() => ed(page, (h) => h.getSelection())).toEqual({ from: at, to: at });
};
const content = (page: Page) => page.locator(".editor-host .cm-content");

/** The note text with every written date-time replaced by <T>, so the exact bytes around it can be compared. */
const masked = async (page: Page) =>
  (await value(page)).replace(/\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:Z|[+-]\d{2}:\d{2})/g, "<T>");

const HEAD = "---\nid: 01J0000000000000000000000\n---\n";

test.beforeEach(async ({ page }) => {
  await page.addInitScript(() => {
    (window as unknown as { __postapadE2E: boolean }).__postapadE2E = true;
  });
  await page.goto("/");
  await expect(content(page)).toBeVisible();
  await page.waitForFunction(() => "__postapadEditor" in window);
  await page.getByTestId("new-note").click();
  await expect(content(page)).toHaveAttribute("contenteditable", "true");
});

test("clicking a checkbox writes the time at the line end; unchecking removes it; one undo each", async ({
  page,
}) => {
  const text = `${HEAD}- [ ] 우유\n- [ ] 계란\n`;
  await setValue(page, text);
  const box = page.locator(".cm-md-task input").first();
  await box.click();
  await expect.poll(() => masked(page)).toBe(`${HEAD}- [x] 우유 ✅ <T>\n- [ ] 계란\n`);
  const checked = await value(page);
  await page.keyboard.press("ControlOrMeta+z");
  expect(await value(page)).toBe(text); // one undo step restores the exact bytes
  await page.keyboard.press("ControlOrMeta+Shift+z");
  expect(await value(page)).toBe(checked);
  await box.click();
  await expect.poll(() => value(page)).toBe(text); // unchecking removes the stamp: the original bytes
});

test("the check chord and the label chord write and remove stamps", async ({ page }) => {
  const text = `${HEAD}- [ ] 할 일\n앞 [긴급] 뒤\n`;
  await setValue(page, text);
  // Focus first, then place the caret: in WebKit a native focus() after a programmatic selection moves the caret
  // (to the end of the note), so the chord would act on the wrong line.
  await content(page).focus();
  await place(page, text.indexOf("할 일"));
  await page.keyboard.press("Control+Shift+Enter");
  await expect.poll(() => masked(page)).toBe(`${HEAD}- [x] 할 일 ✅ <T>\n앞 [긴급] 뒤\n`);
  await page.keyboard.press("Control+Shift+Enter");
  await expect.poll(() => value(page)).toBe(text);
  await select(page, text.indexOf("[긴급]") + 2);
  await page.keyboard.press("Control+Shift+Enter");
  await expect.poll(() => masked(page)).toBe(`${HEAD}- [ ] 할 일\n앞 ~~[긴급]~~ ✅ <T> 뒤\n`);
  await page.keyboard.press("Control+Shift+Enter");
  await expect.poll(() => value(page)).toBe(text);
});

test("the views show the resolve time, newest first, and write stamps", async ({ page }) => {
  await page.waitForFunction(() => "__postapadTest" in globalThis);
  const body = `- [x] 오래된 ✅ 2026-12-01
- [x] 최근 ✅ 2026-12-04T09:15:00+09:00
- [x] 시각 없음
- [ ] 미완
`;
  await page.evaluate(
    async (text) => {
      const h = (
        globalThis as unknown as {
          __postapadTest: { ids(): string[]; setBody(id: string, b: string): Promise<void> };
        }
      ).__postapadTest;
      await h.setBody(h.ids()[h.ids().length - 1]!, text);
    },
    `Views
${body}`,
  );
  await page.getByTestId("open-checkboxes").click();
  const done = page.getByTestId("check-done");
  await expect(done.getByTestId("check-text")).toHaveText(["최근", "오래된", "시각 없음"]);
  await expect(done.getByTestId("resolved-at")).toHaveCount(2);
  await expect(done.getByTestId("check-row").nth(2).getByTestId("resolved-at")).toHaveCount(0);
  await page.getByTestId("check-open").getByTestId("check-toggle").click();
  await expect(done.getByTestId("resolved-at")).toHaveCount(3);
  await expect(done.getByTestId("check-text").first()).toHaveText("미완");
});

test("the setting turns writing off, is kept after a reload, and unchecking still removes a stamp", async ({
  page,
}) => {
  await page.keyboard.press("Control+Shift+P");
  await page.getByRole("dialog").getByRole("combobox").fill("settings");
  await page.keyboard.press("Enter");
  const dialog = page.getByTestId("settings-dialog");
  await dialog.getByLabel("Record resolve time").uncheck();
  await page.keyboard.press("Escape");
  await page.reload();
  await page.waitForFunction(() => "__postapadEditor" in window);
  await page.getByTestId("new-note").click();
  await expect(content(page)).toHaveAttribute("contenteditable", "true");
  const text = `${HEAD}- [ ] 우유\n- [x] 계란 ✅ 2026-12-04T09:15:00+09:00\n`;
  await setValue(page, text);
  await page.locator(".cm-md-task input").first().click();
  await expect.poll(() => value(page)).toBe(text.replace("[ ] 우유", "[x] 우유"));
  await page.locator(".cm-md-task input").nth(1).click();
  await expect.poll(() => value(page)).toBe(`${HEAD}- [x] 우유\n- [ ] 계란\n`);
});

test("real IME composition (Chromium): no lost or doubled Hangul; the stamp goes after the committed syllable", async ({
  page,
  browserName,
}) => {
  test.skip(browserName !== "chromium", "IME events are driven through the DevTools protocol");
  const text = `${HEAD}- [ ] 우유 `;
  await setValue(page, text);
  await select(page, text.length);
  await content(page).focus();
  const cdp = await page.context().newCDPSession(page);
  const compose = async () => {
    for (const step of ["ㅎ", "하", "한"])
      await cdp.send("Input.imeSetComposition", {
        text: step,
        selectionStart: step.length,
        selectionEnd: step.length,
      });
  };
  // The check command is not run on a key that belongs to the composition; the syllable is kept once.
  await compose();
  await page.keyboard.press("ControlOrMeta+Enter");
  await expect.poll(() => value(page)).toBe(`${HEAD}- [ ] 우유 한`);
  await cdp.send("Input.insertText", { text: "한" }); // the IME commits
  expect(await value(page)).toBe(`${HEAD}- [ ] 우유 한`);
  await page.keyboard.press("ControlOrMeta+Enter");
  await expect.poll(() => masked(page)).toBe(`${HEAD}- [x] 우유 한 ✅ <T>`);
  await page.keyboard.press("ControlOrMeta+Enter");
  await expect.poll(() => value(page)).toBe(`${HEAD}- [ ] 우유 한`);
  // The resolve chord commits the composition first, then checks the line's box: the stamp follows the syllable.
  await select(page, (await value(page)).length);
  await compose();
  await page.keyboard.press("Control+Shift+Enter");
  await expect.poll(() => masked(page)).toBe(`${HEAD}- [x] 우유 한한 ✅ <T>`);
  await page.keyboard.press("ControlOrMeta+z");
  await expect.poll(() => value(page)).toBe(`${HEAD}- [ ] 우유 한한`);
});
