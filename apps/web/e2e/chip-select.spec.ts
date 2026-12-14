import type { Page } from "@playwright/test";
import { expect, stampsOff, test } from "./fixtures";

// Formatted mode: a Shift+click or a mouse drag across a note-link chip selects exactly the range between the two
// pointer positions. The chip keeps its drawn layout while the button is down (it shows its source only after the
// release), so the selection never jumps into neighbouring text or lines. Copy gives exactly the selected text.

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
const LINK = `[[${ID}|see this]]`;
// Long enough that the source of the link wraps the line when shown.
const TEXT = `alpha ${LINK} omega words that fill the line\nsecond line here\nthird line\n`;
const LINK_TO = TEXT.indexOf("]]") + 2;
const OMEGA_E = TEXT.indexOf("omega") + 2; // the boundary before "e" of "omega"

/** Viewport point just right of the left edge of character `index` of `needle` in the editor's first line. */
const charPoint = (page: Page, needle: string, index: number) =>
  page.evaluate(
    ([n, i]) => {
      const line = document.querySelector(".editor-host .cm-content .cm-line")!;
      const walker = document.createTreeWalker(line, NodeFilter.SHOW_TEXT);
      for (let node = walker.nextNode(); node; node = walker.nextNode()) {
        const at = (node as Text).data.indexOf(n);
        if (at < 0) continue;
        const range = document.createRange();
        range.setStart(node, at + i);
        range.setEnd(node, at + i + 1);
        const r = range.getBoundingClientRect();
        return { x: r.left + 1, y: r.top + r.height / 2 };
      }
      throw new Error(`no text ${n}`);
    },
    [needle, index] as [string, number],
  );

/** The text/plain a Ctrl+C put on the clipboard event (no clipboard permission needed, so WebKit runs too). */
const copySelection = async (page: Page) => {
  await page.evaluate(() => {
    const w = window as unknown as { __copied?: string };
    delete w.__copied;
    document.addEventListener(
      "copy",
      (e) => {
        w.__copied = e.clipboardData?.getData("text/plain");
      },
      { once: true },
    );
  });
  await page.keyboard.press("ControlOrMeta+c");
  await expect
    .poll(() => page.evaluate(() => (window as unknown as { __copied?: string }).__copied))
    .toBeDefined();
  return page.evaluate(() => (window as unknown as { __copied?: string }).__copied);
};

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
  await page.getByTestId("mode-formatted").click();
  await expect(page.getByTestId("mode-formatted")).toHaveAttribute("aria-pressed", "true");
  await setValue(page, TEXT);
  await expect(page.locator(".cm-md-notelink").first()).toHaveText("see this");
});

test("Shift+click from before to after a link chip selects only that range", async ({ page }) => {
  const start = await charPoint(page, "alpha", 2);
  await page.mouse.click(start.x, start.y);
  await expect.poll(() => selection(page)).toEqual({ from: 2, to: 2 });
  const end = await charPoint(page, "omega", 2);
  await page.keyboard.down("Shift");
  await page.mouse.move(end.x, end.y);
  await page.mouse.down();
  // A hand never holds perfectly still: a pixel of movement before the release.
  await page.mouse.move(end.x + 1, end.y);
  await expect(page.locator(".cm-md-notelink").first()).toHaveText("see this");
  await page.mouse.up();
  await page.keyboard.up("Shift");
  await expect.poll(() => selection(page)).toEqual({ from: 2, to: OMEGA_E });
  // Released: the selected link shows its source.
  await expect(page.locator(".cm-md-notelink-raw")).toHaveCount(1);
  expect(await copySelection(page)).toBe(TEXT.slice(2, OMEGA_E));
  expect(await value(page)).toBe(TEXT);
});

test("a drag across a link chip keeps the chip drawn until the release", async ({ page }) => {
  const start = await charPoint(page, "alpha", 2);
  const end = await charPoint(page, "omega", 2);
  await page.mouse.move(start.x, start.y);
  await page.mouse.down();
  await page.mouse.move(end.x, end.y, { steps: 8 });
  // Still drawn as a chip while the button is down: the text under the pointer has not moved.
  await expect(page.locator(".cm-md-notelink").first()).toHaveText("see this");
  await expect(page.locator(".cm-md-notelink-raw")).toHaveCount(0);
  await page.mouse.move(end.x, end.y);
  await page.mouse.up();
  await expect.poll(() => selection(page)).toEqual({ from: 2, to: OMEGA_E });
  await expect(page.locator(".cm-md-notelink-raw")).toHaveCount(1);
  expect(await copySelection(page)).toBe(TEXT.slice(2, OMEGA_E));
  expect(await value(page)).toBe(TEXT);
});

test("a drag ending at the edge of a link chip takes the whole link", async ({ page }) => {
  const start = await charPoint(page, "alpha", 2);
  const chip = (await page.locator(".cm-md-notelink").first().boundingBox())!;
  await page.mouse.move(start.x, start.y);
  await page.mouse.down();
  await page.mouse.move(chip.x + chip.width - 1, chip.y + chip.height / 2, { steps: 6 });
  await page.mouse.up();
  await expect.poll(() => selection(page)).toEqual({ from: 2, to: LINK_TO });
  expect(await copySelection(page)).toBe(TEXT.slice(2, LINK_TO));
});

test("keyboard selection still shows the link source at once", async ({ page }) => {
  await content(page).focus(); // focus first: in WebKit a native focus() after a programmatic selection moves the caret
  await ed(page, (h) => h.setSelection(2));
  await expect.poll(() => selection(page)).toEqual({ from: 2, to: 2 });
  await expect(page.locator(".cm-md-notelink-raw")).toHaveCount(0);
  await page.keyboard.press("Shift+End");
  await expect(page.locator(".cm-md-notelink-raw")).toHaveCount(1);
});
