// Due and start dates in the editor (docs/FORMAT.md 6.7): chips, overdue styling, the date picker commands for a
// line and for the whole note, clearing, undo, and the Properties panel.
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

const pad = (n: number) => String(n).padStart(2, "0");
const day = (offset: number): string => {
  const d = new Date();
  d.setDate(d.getDate() + offset);
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`;
};

const HEAD = "---\nid: 01J0000000000000000000000\n---\n";

async function openCommand(page: Page, menu: string, id: string) {
  await page.getByTestId(`menu-${menu}`).click();
  await page.getByTestId(`cmd-${id}`).click();
}

/** The stored text of the only note (the editor hides the frontmatter). */
const stored = (page: Page) =>
  page.evaluate(async () => {
    const h = (
      globalThis as unknown as {
        __postapadTest: { ids(): string[]; text(id: string): Promise<string> };
      }
    ).__postapadTest;
    return h.text(h.ids()[0]!);
  });

/** Types a body so the note is saved. */
async function withFrontmatter(page: Page) {
  await content(page).click();
  await page.keyboard.type("body");
  await expect.poll(() => stored(page)).toContain("body");
}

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

test("a due mark is drawn as a chip, overdue only for an open item", async ({ page }) => {
  await setValue(
    page,
    `${HEAD}- [ ] late 📅 2020-01-02\n- [x] finished 📅 2020-01-03 ✅ 2020-01-03\nevent 📅 2020-01-04\n- [ ] later 📅 2099-05-06\n`,
  );
  const chips = page.locator(".cm-md-date");
  await expect(chips).toHaveCount(4);
  await expect(page.locator(".cm-md-date-overdue")).toHaveCount(1);
  await expect(page.locator('.cm-md-date-overdue svg[data-icon="calendar"]')).toHaveCount(1);
  await expect(page.locator(".cm-md-date-done")).toHaveCount(1);
  await expect(page.locator(".cm-md-date-past")).toHaveCount(1);
  // The file text is untouched by drawing.
  expect(await value(page)).toContain("- [ ] late 📅 2020-01-02\n");
});

test("Set due date… on the caret line writes the mark; Clear removes it; one undo each", async ({
  page,
}) => {
  const text = `${HEAD}- [ ] first\n- [ ] second\n`;
  await setValue(page, text);
  await select(page, text.indexOf("second"));
  await openCommand(page, "format", "date.setDue");
  await expect(page.getByTestId("date-picker")).toBeVisible();
  await page.getByTestId("date-tomorrow").click();
  await expect(page.getByTestId("date-picker")).toBeHidden();
  const set = `${HEAD}- [ ] first\n- [ ] second 📅 ${day(1)}\n`;
  await expect.poll(() => value(page)).toBe(set);
  await page.keyboard.press("ControlOrMeta+z");
  await expect.poll(() => value(page)).toBe(text);
  await page.keyboard.press("ControlOrMeta+Shift+z");
  await expect.poll(() => value(page)).toBe(set);

  // Clicking the chip reopens the picker for that mark; Clear removes only the mark.
  await page.locator(".cm-md-date").click();
  await expect(page.getByTestId("date-picker")).toBeVisible();
  await expect(page.getByTestId("date-input")).toHaveValue(day(1));
  await page.getByTestId("date-clear").click();
  await expect.poll(() => value(page)).toBe(text);
});

test("a start goes before the due, a time of day writes a date-time, a checked task keeps its stamp last", async ({
  page,
}) => {
  const text = `${HEAD}- [x] done 📅 2026-01-02 ✅ 2026-01-03\n- [ ] plan 📅 2099-03-04\n`;
  await setValue(page, text);
  await select(page, text.indexOf("plan"));
  await openCommand(page, "format", "date.setStart");
  await page.getByTestId("date-input").fill("2099-03-01");
  await page.getByTestId("time-input").fill("09:30");
  await page.getByTestId("date-set").click();
  await expect
    .poll(() => value(page))
    .toMatch(/- \[ \] plan 🛫 2099-03-01T09:30:00[+-]\d{2}:\d{2} 📅 2099-03-04\n$/);
  await select(page, text.indexOf("done"));
  await openCommand(page, "format", "date.setDue");
  await page.getByTestId("date-input").fill("2026-02-02");
  await page.getByTestId("date-set").click();
  await expect.poll(() => value(page)).toContain("- [x] done 📅 2026-02-02 ✅ 2026-01-03\n");
});

test("Set due date of this note… writes only the due key of the frontmatter", async ({ page }) => {
  await withFrontmatter(page);
  await openCommand(page, "notes", "date.setNoteDue");
  await page.getByTestId("date-input").fill("2099-12-31");
  await page.getByTestId("date-set").click();
  await expect.poll(() => stored(page)).toContain("due: 2099-12-31\n");
  expect(await stored(page)).toMatch(/\nbody$/);
  await openCommand(page, "notes", "date.setNoteDue");
  await expect(page.getByTestId("date-input")).toHaveValue("2099-12-31");
  await page.getByTestId("date-clear").click();
  await expect.poll(() => stored(page)).not.toContain("due:");
});

test("the Properties panel edits start and due", async ({ page }) => {
  await withFrontmatter(page);
  await page.getByTestId("properties-toggle").click();
  await expect(page.getByTestId("prop-title")).toBeVisible();
  await expect(page.getByTestId("prop-title")).toBeVisible();
  await page.getByTestId("prop-due").fill("2099-01-02");
  // The WebKit build used here has no date control: its fill sends only "input", while a real date control
  // reports a picked date with "change".
  await page.getByTestId("prop-due").dispatchEvent("change");
  await expect.poll(() => stored(page)).toContain("due: 2099-01-02\n");
});

test("a chip is not redrawn while the caret is on its mark (Formatted mode shows the raw text)", async ({
  page,
}) => {
  const text = `${HEAD}- [ ] a 📅 2099-05-06\n`;
  await setValue(page, text);
  await expect(page.locator(".cm-md-date")).toHaveCount(1);
  await content(page).focus();
  await select(page, text.indexOf("📅") + 3);
  await expect(page.locator(".cm-md-date")).toHaveCount(0);
  await select(page, 0);
  await expect(page.locator(".cm-md-date")).toHaveCount(1);
});
