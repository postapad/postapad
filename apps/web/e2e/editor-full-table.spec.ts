import type { Page } from "@playwright/test";
import { expect, test } from "./fixtures";

// Full mode table widget: text typed in a cell reaches the stored text key by key, Tab / Shift+Tab move between
// cells, Tab in the last cell and the tools add a row, cells draw their inline Markdown until they get focus.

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
const content = (page: Page) => page.locator(".editor-host .cm-content");
const cell = (page: Page, r: number, c: number) =>
  page.locator(`.cm-full-cell[data-row="${r}"][data-col="${c}"]`);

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

test("typing in a cell reaches the text key by key; Tab moves on and adds a row at the end", async ({
  page,
}) => {
  const text = "| 이름 | 수량 |\r\n| - | - |\r\n| 사과 | 3 |\r\n\r\n끝";
  await setValue(page, text);
  await cell(page, 1, 0).click();
  await page.keyboard.press("End");
  await page.keyboard.type("들", { delay: 30 });
  // No blur, no Enter: the text is already in the document.
  await expect.poll(() => value(page)).toBe(text.replace("사과", "사과들"));
  await page.keyboard.press("Tab");
  await expect(cell(page, 1, 1)).toBeFocused();
  await page.keyboard.press("End");
  await page.keyboard.type("0|", { delay: 30 });
  await expect
    .poll(() => value(page))
    .toBe("| 이름 | 수량 |\r\n| - | - |\r\n| 사과들 | 30\\| |\r\n\r\n끝");
  await page.keyboard.press("Shift+Tab");
  await expect(cell(page, 1, 0)).toBeFocused();
  await page.keyboard.press("Tab");
  // Tab in the last cell adds a row below and moves into it.
  await page.keyboard.press("Tab");
  await expect(cell(page, 2, 0)).toBeFocused();
  await page.keyboard.type("배", { delay: 30 });
  await expect
    .poll(() => value(page))
    .toBe("| 이름 | 수량 |\r\n| - | - |\r\n| 사과들 | 30\\| |\r\n| 배 |  |\r\n\r\n끝");
  // Escape leaves the table past the blank line under it: text typed right under a table would join it (GFM).
  await page.keyboard.press("Escape");
  await expect(content(page)).toBeFocused();
  await page.keyboard.type("!", { delay: 30 });
  await expect.poll(() => value(page)).toContain("| 배 |  |\r\n\r\n!끝");
});

test("cells draw inline Markdown and show the raw text while focused", async ({ page }) => {
  const text = "| a | b |\n| - | - |\n| **굵게** | `x` |\n";
  await setValue(page, text);
  const c = cell(page, 1, 0);
  await expect(c.locator("strong")).toHaveText("굵게");
  await expect(cell(page, 1, 1).locator("code")).toHaveText("x");
  await c.click();
  await expect(c).toHaveText("**굵게**");
  await expect(c.locator("strong")).toHaveCount(0);
  await page.keyboard.press("Escape");
  await expect(c.locator("strong")).toHaveText("굵게");
  expect(await value(page)).toBe(text);
});

test("the table tools and Alt+Shift+arrows add and remove rows and columns", async ({ page }) => {
  const text = "| a | b |\n| - | - |\n| 1 | 2 |\n| 3 | 4 |\n";
  await setValue(page, text);
  await cell(page, 1, 0).click();
  await page.getByRole("button", { name: "Add row" }).click();
  await expect
    .poll(() => value(page))
    .toBe("| a | b |\n| - | - |\n| 1 | 2 |\n|  |  |\n| 3 | 4 |\n");
  await page.getByRole("button", { name: "Delete row" }).click();
  await expect.poll(() => value(page)).toBe("| a | b |\n| - | - |\n| 1 | 2 |\n| 3 | 4 |\n");
  await cell(page, 1, 0).click();
  await page.keyboard.press("Alt+Shift+ArrowRight");
  await expect
    .poll(() => value(page))
    .toBe("| a |  | b |\n| - | --- | - |\n| 1 |  | 2 |\n| 3 |  | 4 |\n");
  await expect(cell(page, 1, 1)).toBeFocused();
  await page.keyboard.press("Alt+Shift+ArrowLeft");
  await expect.poll(() => value(page)).toBe(text);
});

test("arrow keys enter the table from the text above and leave it below", async ({ page }) => {
  const text = "앞\n\n| a | b |\n| - | - |\n| 1 | 2 |\n\n뒤";
  await setValue(page, text);
  await content(page).click();
  await page.evaluate(() =>
    (window as unknown as { __postapadEditor: Hook }).__postapadEditor.setSelection(2),
  );
  await page.keyboard.press("ArrowDown");
  await expect(cell(page, 0, 0)).toBeFocused();
  await page.keyboard.press("ArrowDown");
  await page.keyboard.press("ArrowDown");
  await expect(content(page)).toBeFocused();
  await page.keyboard.type("x", { delay: 30 });
  await expect.poll(() => value(page)).toBe(text.replace("\n\n뒤", "\n\nx뒤"));
});

test("typing in a tall table keeps the focus in the cell and every key", async ({ page }) => {
  const rows = Array.from({ length: 500 }, (_, i) => `| 행${i} | ${i} | **굵게** |`).join("\n");
  const text = "앞\n\n| a | b | c |\n| - | - | - |\n" + rows + "\n";
  await setValue(page, text);
  const c = cell(page, 250, 0);
  await c.scrollIntoViewIfNeeded();
  await c.click();
  await page.keyboard.press("End");
  await page.keyboard.type("가나다", { delay: 30 });
  await expect(c).toBeFocused();
  await expect.poll(() => value(page)).toBe(text.replace("| 행249 |", "| 행249가나다 |"));
});

test("undo and redo in a cell use the note's history", async ({ page }) => {
  const text = "| a | b |\n| - | - |\n| 사과 | 3 |\n";
  await setValue(page, text);
  const c = cell(page, 1, 0);
  await c.click();
  await page.keyboard.press("End");
  await page.keyboard.type("들", { delay: 30 });
  await expect.poll(() => value(page)).toBe(text.replace("사과", "사과들"));
  await page.keyboard.press("ControlOrMeta+z");
  await expect.poll(() => value(page)).toBe(text);
  await expect(c).toHaveText("사과");
  await expect(c).toBeFocused();
  await page.keyboard.press("ControlOrMeta+Shift+z");
  await expect.poll(() => value(page)).toBe(text.replace("사과", "사과들"));
  await expect(c).toHaveText("사과들");
});
