import type { Page } from "@playwright/test";
import { expect, stampsOff, test } from "./fixtures";

// Label chips and note-link chips are objects (Formatted and Full modes): a click selects the whole chip, a drag
// or Alt+Shift+Arrow moves its exact source text as one undo step, a double click edits a label's text (Esc leaves)
// and opens a link.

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
const selection = (page: Page) => ed(page, (h) => h.getSelection());
const content = (page: Page) => page.locator(".editor-host .cm-content");

const ID = "01HZZZZZZZZZZZZZZZZZZZZZZZ";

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

for (const mode of ["formatted", "full"] as const) {
  test.describe(`${mode} mode`, () => {
    test.beforeEach(async ({ page }) => {
      await page.getByTestId(`mode-${mode}`).click();
      await expect(page.getByTestId(`mode-${mode}`)).toHaveAttribute("aria-pressed", "true");
    });

    test("a click selects the whole label; a drag moves it as one undo step", async ({ page }) => {
      const text = "first [중요] middle\nsecond line end\n";
      await setValue(page, text);
      const chip = page.locator(".cm-md-label").first();
      await expect(chip).toHaveText("중요");
      await chip.click();
      expect(await selection(page)).toEqual({ from: 6, to: 10 });
      await expect(chip).toHaveText("중요"); // still drawn as a chip, brackets hidden
      const target = await content(page).locator(".cm-line").nth(1).boundingBox();
      const from = (await chip.boundingBox())!;
      await page.mouse.move(from.x + from.width / 2, from.y + from.height / 2);
      await page.mouse.down();
      await page.mouse.move(from.x + from.width / 2 + 10, from.y + from.height / 2 + 10, {
        steps: 3,
      });
      await page.mouse.move(target!.x + target!.width - 4, target!.y + target!.height / 2, {
        steps: 5,
      });
      await page.mouse.up();
      expect(await value(page)).toBe("first  middle\nsecond line end[중요]\n");
      await page.keyboard.press("ControlOrMeta+z");
      expect(await value(page)).toBe(text);
    });

    test("a resolved label travels with its stamp", async ({ page }) => {
      const stamp = "✅ 2026-12-05T14:02:11+09:00";
      await setValue(page, `~~[긴급]~~ ${stamp} — head\ntail\n`);
      const chip = page.locator(".cm-md-label").first();
      await chip.click();
      await page.keyboard.press("Alt+Shift+ArrowRight");
      expect(await value(page)).toBe(` —~~[긴급]~~ ${stamp} head\ntail\n`);
      // A move that would put `~~` right after a letter is refused (GFM reads `head~~[긴급]~~` as an open label):
      // the text stays as it was.
      await page.keyboard.press("Alt+Shift+ArrowRight");
      expect(await value(page)).toBe(` —~~[긴급]~~ ${stamp} head\ntail\n`);
      const sel = await selection(page);
      expect(sel.to - sel.from).toBe(`~~[긴급]~~ ${stamp}`.length);
    });

    test("Alt+Shift+Left moves a selected label back by a word", async ({ page }) => {
      await setValue(page, "a b [중요] c\n");
      await page.locator(".cm-md-label").first().click();
      await page.keyboard.press("Alt+Shift+ArrowLeft");
      expect(await value(page)).toBe("a [중요]b  c\n");
    });

    test("Alt+Shift+Right moves a selected note link by a word", async ({ page }) => {
      await setValue(page, `a [[${ID}|링크]] b c d\n`);
      const chip = page.locator(".cm-md-notelink").first();
      await chip.click();
      await page.keyboard.press("Alt+Shift+ArrowRight");
      expect(await value(page)).toBe(`a  b[[${ID}|링크]] c d\n`);
      await page.keyboard.press("ControlOrMeta+z");
      expect(await value(page)).toBe(`a [[${ID}|링크]] b c d\n`);
    });

    test("a double click edits a label's text; Esc selects the chip again", async ({ page }) => {
      await setValue(page, `x [[${ID}|링크]] y [중요]\n`);
      const label = page.locator(".cm-md-label").first();
      await label.dblclick();
      const sel = await selection(page);
      expect(sel.from).toBe(sel.to);
      const name = `x [[${ID}|링크]] y [`.length;
      expect(sel.from).toBeGreaterThanOrEqual(name);
      expect(sel.to).toBeLessThanOrEqual(name + 2);
      await page.keyboard.type("q");
      const typed = await value(page);
      expect(typed.replace("q", "")).toBe(`x [[${ID}|링크]] y [중요]\n`);
      // "중요q" names no label (no chip): take the letter back, then Esc selects the label chip again.
      await page.keyboard.press("Backspace");
      await page.keyboard.press("Escape");
      const after = await selection(page);
      expect(after.to - after.from).toBe("[중요]".length);
      // Clicking elsewhere leaves editing: the caret is outside the chip.
      await page.mouse.click(1, 1);
    });

    test("a double click on a link chip never edits it; the text stays unchanged", async ({
      page,
    }) => {
      const text = `x [[${ID}|링크]] y\n`;
      await setValue(page, text);
      await page.locator(".cm-md-notelink").first().dblclick();
      // The link points nowhere: the app says so instead of opening anything.
      await expect(page.getByText("No note matches this link.")).toBeVisible();
      expect(await value(page)).toBe(text);
    });

    test("Ctrl+click on a link does not select the chip; the text stays unchanged", async ({
      page,
    }) => {
      await setValue(page, `x [[${ID}|링크]] y\n`);
      await page
        .locator(".cm-md-notelink")
        .first()
        .click({ modifiers: ["Control"] });
      const sel = await selection(page);
      expect(sel.to - sel.from).toBe(0);
      expect(await value(page)).toBe(`x [[${ID}|링크]] y\n`);
    });
  });
}

test("the Resolve button shows for a selected label chip and resolves it", async ({ page }) => {
  await setValue(page, "a [중요] b\n");
  await page.locator(".cm-md-label").first().click();
  const button = page.locator(".cm-label-resolve-btn");
  await expect(button).toBeVisible();
  await expect(button).toHaveAttribute("title", /Resolve this label/);
  await button.click();
  expect(await value(page)).toBe("a ~~[중요]~~ b\n");
});
