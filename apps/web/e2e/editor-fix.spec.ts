import type { Page } from "@playwright/test";
import { expect, stampsOff, test } from "./fixtures";

// Editor batch: an embed-only line follows the CommonMark block rules, select-all + typing leaves no trailing
// newline, and the first click in a freshly focused Formatted editor lands where it was pressed.
interface Hook {
  getValue(): string;
  setValue(text: string): void;
  getMode(): string;
  setSelection(from: number, to?: number): void;
  getSelection(): { from: number; to: number };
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
const selection = (page: Page) =>
  page.evaluate(() =>
    (window as unknown as { __postapadEditor: Hook }).__postapadEditor.getSelection(),
  );
const content = (page: Page) => page.locator(".editor-host .cm-content");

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
  test(`${mode}: an embed line that is a setext heading or a lazy continuation is text, not a box`, async ({
    page,
  }) => {
    if (mode === "full") await page.getByTestId("mode-full").click();
    await setValue(
      page,
      [
        "- item",
        "![[lazy.txt]]",
        "",
        "![[setext.txt]]",
        "---",
        "",
        "para",
        "![[under.txt]]",
        "===",
        "",
        "> quote",
        "![[quoted.txt]]",
        "",
        "![[real.txt]]",
        "",
      ].join("\n"),
    );
    await page.evaluate(() => (document.activeElement as HTMLElement | null)?.blur());
    // Only the free-standing embed is drawn as a box; the other four stay text.
    await expect(page.locator(".cm-embed")).toHaveCount(1);
    const text = await content(page).innerText();
    for (const n of ["lazy.txt", "setext.txt", "under.txt", "quoted.txt"])
      expect(text).toContain(`![[${n}]]`);
    expect(text).not.toContain("![[real.txt]]");
  });
}

test("select all then typing replaces the whole text with no trailing newline", async ({
  page,
}) => {
  for (const initial of ["old text", "old text\n", "a\n\nb\n"]) {
    await setValue(page, initial);
    await content(page).click();
    await page.keyboard.press("ControlOrMeta+a");
    await page.keyboard.type("new");
    await expect.poll(() => value(page)).toBe("new");
  }
});

test("the first click in a freshly focused Formatted editor lands on the pressed line", async ({
  page,
}) => {
  const lines = Array.from({ length: 40 }, (_, i) => `line number ${i} with **bold** text`);
  const id = await page.evaluate(() => {
    const h = (globalThis as unknown as { __postapadTest: { ids(): string[] } }).__postapadTest;
    return h.ids()[h.ids().length - 1]!;
  });
  await page.evaluate(
    ([i, b]) =>
      (
        globalThis as unknown as {
          __postapadTest: { setBody(i: string, b: string): Promise<void> };
        }
      ).__postapadTest.setBody(i!, b!),
    [id, lines.join("\n\n")],
  );
  await page.reload();
  await page.waitForFunction(() => "__postapadEditor" in window);
  await page.locator("[data-testid=note-row] .note-open").first().click();
  const target = content(page).locator(".cm-line", { hasText: "line number 3 " });
  await expect(target).toBeVisible();
  const box = (await target.boundingBox())!;
  await page.mouse.click(box.x + 40, box.y + box.height / 2);
  const text = await value(page);
  const at = (await selection(page)).from;
  expect(text.slice(0, at).split("\n").length).toBe(7);
});
