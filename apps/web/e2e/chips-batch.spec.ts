import type { Page } from "@playwright/test";
import { expect, stampsOff, test } from "./fixtures";

// Editor chips: Make label in the context menu, auto-scroll while dragging a chip, a double click on a textless
// link, and chips drawn inside Full-mode table cells.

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
const content = (page: Page) => page.locator(".editor-host .cm-content");
const ID = "01HZZZZZZZZZZZZZZZZZZZZZZZ";
const BS = String.fromCharCode(92);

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
});

test("Make label in the editor context menu defines the bracket word", async ({ page }) => {
  const text = "[zzfoo] here";
  await setValue(page, text);
  await expect(page.locator(".cm-md-label")).toHaveCount(0);
  await page
    .locator(".editor-host .cm-line")
    .first()
    .click({ button: "right", position: { x: 24, y: 8 } });
  const item = page.getByTestId("editor-make-label");
  await expect(item).toHaveText(/zzfoo/);
  await item.click();
  // The caret is still in it, so the chip shows its brackets.
  await expect(page.locator(".cm-md-label")).toHaveText("[zzfoo]");
  expect(await value(page)).toBe(text);
});

test("the context menu stays the browser's on text that is not bracket text", async ({ page }) => {
  await setValue(page, "plain words\n");
  await ed(page, (h) => h.setSelection(2));
  await page
    .locator(".editor-host .cm-line")
    .first()
    .dispatchEvent("contextmenu", { clientX: 300, clientY: 300 });
  await expect(page.getByTestId("editor-make-label")).toHaveCount(0);
});

test("dragging a chip to the bottom edge scrolls the editor", async ({ page }) => {
  await page.getByTestId("mode-formatted").click();
  const lines = Array.from({ length: 150 }, (_, i) => `line ${i}`).join("\n");
  const text = `top [중요] x\n${lines}\n`;
  await setValue(page, text);
  const chip = page.locator(".cm-md-label").first();
  await expect(chip).toHaveText("중요");
  const scroller = page.locator(".editor-host .cm-scroller");
  const box = (await scroller.boundingBox())!;
  const from = (await chip.boundingBox())!;
  await chip.click();
  await page.mouse.move(from.x + from.width / 2, from.y + from.height / 2);
  await page.mouse.down();
  await page.mouse.move(from.x + 40, from.y + 40, { steps: 3 });
  await page.mouse.move(box.x + box.width / 2, box.y + box.height - 6, { steps: 5 });
  await expect
    .poll(() => scroller.evaluate((el) => el.scrollTop), { timeout: 5000 })
    .toBeGreaterThan(50);
  await page.mouse.up();
});

test("a double click on a textless link puts the caret before its closing brackets", async ({
  page,
}) => {
  const text = `x [[${ID}]] y\n`;
  await setValue(page, text);
  await page.locator(".cm-md-notelink").first().dblclick();
  expect(await value(page)).toBe(text);
  const sel = await ed(page, (h) => h.getSelection());
  expect(sel).toEqual({ from: `x [[${ID}`.length, to: `x [[${ID}`.length });
});

test("chips draw inside a Full-mode table cell and the cell text stays as typed", async ({
  page,
}) => {
  await page.getByTestId("mode-full").click();
  const text = `| a | b |\n| - | - |\n| [중요] | [[${ID}${BS}|링크]] |\n`;
  await setValue(page, text);
  await expect(page.locator(".cm-full-cell .cm-md-label")).toHaveText("중요");
  await expect(page.locator(".cm-full-cell .cm-md-notelink")).toHaveText("링크");
  expect(await value(page)).toBe(text);
});
