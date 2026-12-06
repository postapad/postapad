// Resolve stamps drawn as chips (docs/FORMAT.md 6.4) in the editor, and the sortable Resolved column of the views.
import type { Page } from "@playwright/test";
import { expect, test } from "./fixtures";

interface Hook {
  getValue(): string;
  setValue(text: string): void;
  setSelection(from: number, to?: number): void;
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
const content = (page: Page) => page.locator(".editor-host .cm-content");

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

test("a stamp is a chip, raw text next to the caret, and the note text is unchanged", async ({
  page,
}) => {
  const text = `${HEAD}- [x] 우유 ✅ 2026-12-04T09:15:00+09:00\n- [x] 계란 ✅ 2026-12-01\n\n끝\n`;
  await setValue(page, text);
  await select(page, text.length - 2);
  const chips = page.locator(".cm-md-stamp");
  await expect(chips).toHaveCount(2);
  await expect(chips.nth(1)).toHaveText("✓ 2026-12-01");
  await expect(chips.first()).toHaveText(/^✓ \d{4}-\d{2}-\d{2} \d{2}:\d{2}$/);
  await expect(chips.first()).toHaveAttribute("title", "✅ 2026-12-04T09:15:00+09:00");
  expect(await value(page)).toBe(text);
  // The caret in the stamp shows its text.
  await select(page, text.indexOf("2026-12-01") + 3);
  await expect(page.locator(".cm-md-stamp:not(.cm-md-stamp-raw)")).toHaveCount(1);
  await expect(page.locator(".cm-md-stamp-raw")).toHaveCount(1);
  await expect(content(page)).toContainText("✅ 2026-12-01");
  expect(await value(page)).toBe(text);
});

test("checking a box shows a chip", async ({ page }) => {
  await setValue(page, `${HEAD}- [ ] 우유\n\n끝\n`);
  await page.locator(".cm-md-task input").first().click();
  await expect(page.locator(".cm-md-stamp")).toHaveCount(1);
  await expect(page.locator(".cm-md-stamp")).toHaveText(/^✓ \d{4}-\d{2}-\d{2} \d{2}:\d{2}$/);
});

test("the Resolved column sorts newest or oldest first, unknown times last", async ({ page }) => {
  await page.waitForFunction(() => "__postapadTest" in globalThis);
  await page.evaluate(async (text) => {
    const h = (
      globalThis as unknown as {
        __postapadTest: { ids(): string[]; setBody(id: string, b: string): Promise<void> };
      }
    ).__postapadTest;
    await h.setBody(h.ids()[h.ids().length - 1]!, text);
  }, `Views\n- [x] 오래된 ✅ 2026-12-01\n- [x] 최근 ✅ 2026-12-04T09:15:00+09:00\n- [x] 시각 없음\n`);
  await page.getByTestId("open-checkboxes").click();
  const done = page.getByTestId("check-done");
  await expect(done.getByTestId("check-text")).toHaveText(["최근", "오래된", "시각 없음"]);
  await page.getByTestId("sort-resolved").click();
  await expect(done.getByTestId("check-text")).toHaveText(["오래된", "최근", "시각 없음"]);
  await page.getByTestId("sort-resolved").click();
  await expect(done.getByTestId("check-text")).toHaveText(["최근", "오래된", "시각 없음"]);
});
