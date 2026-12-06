import type { Page } from "@playwright/test";
import { expect, test } from "./fixtures";

// Follow-ups to note embeds: checkbox and label toggles inside an embed box write to the embedded note; `![[`
// autocomplete; Backspace next to a drawn embed reveals its source instead of deleting it; Ctrl/Cmd+P in a note
// window; broken-link list entries for missing embed targets; embed boxes in board stickers.

interface Editor {
  getValue(): string;
  setValue(text: string): void;
  setSelection(from: number, to?: number): void;
  getSelection(): { from: number; to: number };
}
interface Hook {
  setBody(id: string, body: string): Promise<void>;
  ids(): string[];
  text(id: string): Promise<string>;
}
const value = (page: Page) =>
  page.evaluate(() =>
    (window as unknown as { __postapadEditor: Editor }).__postapadEditor.getValue(),
  );
const select = (page: Page, at: number) =>
  page.evaluate(
    (p) => (window as unknown as { __postapadEditor: Editor }).__postapadEditor.setSelection(p),
    at,
  );
const caret = (page: Page) =>
  page.evaluate(
    () => (window as unknown as { __postapadEditor: Editor }).__postapadEditor.getSelection().from,
  );
const content = (page: Page) => page.locator(".editor-host .cm-content");
const boxes = (page: Page) => page.getByTestId("note-embed");
const setBody = (page: Page, id: string, body: string) =>
  page.evaluate(
    ([i, b]) => (globalThis as unknown as { __postapadTest: Hook }).__postapadTest.setBody(i!, b!),
    [id, body],
  );
const stored = (page: Page, id: string) =>
  page.evaluate(
    (i) => (globalThis as unknown as { __postapadTest: Hook }).__postapadTest.text(i),
    id,
  );
const current = (page: Page) =>
  page.locator("[data-testid=note-row] .note-open[aria-current=true]");

async function newNote(page: Page, body: string): Promise<string> {
  const before = await page.locator("[data-testid=note-row]").count();
  await page.getByTestId("new-note").click();
  await expect(page.getByTestId("note-row")).toHaveCount(before + 1);
  const ids = await page.evaluate(() =>
    (globalThis as unknown as { __postapadTest: Hook }).__postapadTest.ids(),
  );
  const id = ids[ids.length - 1]!;
  await setBody(page, id, body);
  return id.toUpperCase();
}

let alpha = "";
let beta = "";
const BETA = (a: string) => `# Beta\n\n![[${a}|Alpha]]\n\nafter\n`;

test.beforeEach(async ({ page }) => {
  await page.addInitScript(() => {
    (window as unknown as { __postapadE2E: boolean }).__postapadE2E = true;
  });
  await page.goto("/");
  await page.waitForFunction(() => "__postapadTest" in globalThis && "__postapadEditor" in window);
  alpha = await newNote(page, "# Alpha\n\n- [ ] task a\n\n- [ ] task b\n\nsee [중요] here\n");
  beta = await newNote(page, BETA(alpha));
  await expect(current(page)).toContainText("Beta");
  await expect.poll(() => value(page)).toContain("after");
  await expect(content(page)).toHaveAttribute("contenteditable", "true");
});

for (const mode of ["formatted", "full"] as const) {
  test(`${mode}: a checkbox and a label in an embed box are written to the embedded note only`, async ({
    page,
  }) => {
    await page.getByTestId(`mode-${mode}`).click();
    await expect(boxes(page)).toHaveAttribute("data-state", "ready");
    await boxes(page).locator(".pr-check").nth(1).click();
    await expect(boxes(page)).toContainText("☑ task b");
    const after = await stored(page, alpha);
    expect(after).toContain("- [x] task b");
    expect(after).toContain("- [ ] task a");
    expect(await value(page)).toBe(BETA(alpha));
    // Checking again turns it back.
    await boxes(page).locator(".pr-check").nth(1).click();
    await expect(boxes(page)).toContainText("☐ task b");
    expect(await stored(page, alpha)).toContain("- [ ] task b");

    await boxes(page).locator(".pr-label").first().click();
    await expect.poll(() => stored(page, alpha)).toContain("~~[중요]~~");
    expect(await value(page)).toBe(BETA(alpha));
  });
}

test("a read-only second tab refuses a toggle and leaves the embedded note alone", async ({
  page,
  context,
}) => {
  await page.getByTestId("mode-formatted").click();
  await expect(boxes(page)).toHaveAttribute("data-state", "ready");
  const second = await context.newPage();
  await second.addInitScript(() => {
    (window as unknown as { __postapadE2E: boolean }).__postapadE2E = true;
  });
  await second.goto("/");
  await expect(second.getByTestId("banner-other-tab")).toBeVisible();
  await second.getByTestId("note-row").filter({ hasText: "Beta" }).click();
  await second.getByTestId("mode-formatted").click();
  const box = second.getByTestId("note-embed");
  await expect(box).toHaveAttribute("data-state", "ready");
  const before = await stored(page, alpha);
  await box.locator(".pr-check").first().click();
  await expect(box).toHaveAttribute("data-toggle-error", "1");
  await expect(box).toContainText("read-only");
  expect(await stored(page, alpha)).toBe(before);
});

for (const mode of ["markdown", "formatted", "full"] as const) {
  test(`${mode}: typing ![[ opens the note list and Enter writes an embed`, async ({ page }) => {
    await page.getByTestId(`mode-${mode}`).click();
    await content(page).click();
    await page.keyboard.press("Control+End");
    await page.keyboard.type("\n![[");
    const items = page.getByTestId("link-complete-item");
    await expect(items).toHaveCount(1);
    await page.keyboard.type("alp");
    await expect(items.first()).toContainText("Alpha");
    await page.keyboard.press("Enter");
    await expect(items).toHaveCount(0);
    await expect.poll(() => value(page)).toBe(`${BETA(alpha)}\n![[${alpha}|Alpha]]`);
  });
}

test("Backspace after a drawn embed shows its source first and never deletes it", async ({
  page,
}) => {
  await page.getByTestId("mode-formatted").click();
  await expect(boxes(page)).toHaveCount(1);
  const text = `# Beta

![[${alpha}|Alpha]]
after
`;
  await setBody(page, beta, text);
  await expect(boxes(page)).toHaveCount(1);
  const afterLine = text.indexOf("after");
  await content(page).click();
  await select(page, afterLine);
  await expect(boxes(page)).toHaveCount(1);
  await page.keyboard.press("Backspace");
  expect(await value(page)).toBe(text);
  await expect(boxes(page)).toHaveCount(0); // the caret is on the embed line: its source shows
  expect(await caret(page)).toBe(text.indexOf("\nafter"));
  // The next Backspace edits the text of the line like any other.
  await page.keyboard.press("Backspace");
  expect(await value(page)).toBe(text.replace("]]\nafter", "]\nafter"));
});

test("Backspace on the focused box shows the source and deletes nothing", async ({ page }) => {
  await page.getByTestId("mode-formatted").click();
  await expect(boxes(page)).toHaveCount(1);
  await boxes(page).focus();
  await page.keyboard.press("Backspace");
  expect(await value(page)).toBe(BETA(alpha));
  await expect(boxes(page)).toHaveCount(0);
  await expect(content(page)).toContainText(`![[${alpha}|Alpha]]`);
});

test("Ctrl/Cmd+P opens the print dialog in a note window", async ({ page }) => {
  await page
    .locator("[data-testid=note-row]")
    .filter({ hasText: "Beta" })
    .click({ button: "right" });
  const popup = page.waitForEvent("popup");
  await page.getByTestId("note-menu-window").click();
  const w = await popup;
  await expect(w.getByTestId("note-window")).toHaveAttribute("data-state", "ready");
  await expect(w.locator(".cm-content")).toContainText("Beta");
  await w.locator(".cm-content").click();
  const mod = (await w.evaluate(() => /Mac/i.test(navigator.platform))) ? "Meta" : "Control";
  await w.keyboard.press(`${mod}+p`);
  await expect(w.getByTestId("print-dialog")).toBeVisible();
  await w.keyboard.press("Escape");
  await expect(w.getByTestId("print-dialog")).toBeHidden();
  await w.getByTestId("win-print").click();
  await expect(w.getByTestId("print-dialog")).toBeVisible();
});

test("the broken links list shows a note embed whose note is missing", async ({ page }) => {
  await page.getByRole("menuitem", { name: "View", exact: true }).click();
  await page.getByRole("menuitemcheckbox", { name: "Show backlinks" }).click();
  await expect(page.getByTestId("broken-link")).toHaveCount(0);
  await setBody(page, beta, `${BETA(alpha)}\n![[01JFD3Q8ZK7W2N5V9XGMRT4B6C|Gone]]\n`);
  await expect(page.getByTestId("broken-link")).toHaveCount(1);
  await expect(page.getByTestId("broken-state")).toContainText("No note found");
});

test("a sticker preview shows an embed line as a compact box", async ({ page }) => {
  await page.getByTestId("note-row").filter({ hasText: "Beta" }).click({ button: "right" });
  await page.getByTestId("note-menu-board").click();
  await page.getByTestId("menu-view").click();
  await page.getByRole("menuitemcheckbox", { name: "Show sticky board" }).click();
  await expect(page.getByTestId("board")).toBeVisible();
  const embed = page.getByTestId("board-card").getByTestId("board-embed");
  await expect(embed).toHaveAttribute("data-state", "ready");
  await expect(embed).toContainText("task a");
  await expect(embed).not.toContainText("![[");
});
