import type { CDPSession, Page } from "@playwright/test";
import { expect, test } from "./fixtures";

// Note embeds `![[ID|text]]` in the editor: the other note drawn read only in place (Formatted and Full modes),
// the source shown while the caret is on its line, loop / missing states, live updates, writing an embed from the
// picker, switching a link to an embed and back, backlinks for the embedding note, and Korean IME composition on a
// neighbouring line.

interface Editor {
  getValue(): string;
  setValue(text: string): void;
  getSelection(): { from: number; to: number };
  setSelection(from: number, to?: number): void;
}
interface Hook {
  setBody(id: string, body: string): Promise<void>;
  ids(): string[];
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
const content = (page: Page) => page.locator(".editor-host .cm-content");
const boxes = (page: Page) => page.getByTestId("note-embed");
const setBody = (page: Page, id: string, body: string) =>
  page.evaluate(
    ([i, b]) => (globalThis as unknown as { __postapadTest: Hook }).__postapadTest.setBody(i!, b!),
    [id, body],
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

test.beforeEach(async ({ page }) => {
  await page.addInitScript(() => {
    (window as unknown as { __postapadE2E: boolean }).__postapadE2E = true;
  });
  await page.goto("/");
  await page.waitForFunction(() => "__postapadTest" in globalThis && "__postapadEditor" in window);
  alpha = await newNote(page, "# Alpha\n\nAlpha line one\n\n- [ ] task a\n");
  beta = await newNote(page, `# Beta\n\n![[${alpha}|Alpha]]\n\nafter\n`);
  await expect(current(page)).toContainText("Beta");
  await expect.poll(() => value(page)).toContain("after");
  await expect(content(page)).toHaveAttribute("contenteditable", "true");
});

for (const mode of ["formatted", "full"] as const) {
  test(`${mode}: the embedded note is drawn read only, the stored text stays, a click opens it`, async ({
    page,
  }) => {
    const stored = `# Beta\n\n![[${alpha}|Alpha]]\n\nafter\n`;
    await page.getByTestId(`mode-${mode}`).click();
    await expect(boxes(page)).toHaveCount(1);
    await expect(boxes(page)).toHaveAttribute("data-state", "ready");
    await expect(boxes(page)).toContainText("Alpha line one");
    await expect(boxes(page)).toContainText("☐ task a");
    await expect(content(page)).not.toContainText(`![[${alpha}`);
    expect(await value(page)).toBe(stored);
    // Nothing inside the box is editable.
    await expect(page.getByTestId("note-embed").locator("[contenteditable=true]")).toHaveCount(0);
    await page.getByTestId("note-embed-open").click();
    await expect(current(page)).toContainText("Alpha");
  });
}

test("the source shows while the caret is on the embed line and the box returns when it leaves", async ({
  page,
}) => {
  await page.getByTestId("mode-formatted").click();
  await expect(boxes(page)).toHaveCount(1);
  await content(page).click();
  await select(page, "# Beta\n\n".length + 2);
  await expect(boxes(page)).toHaveCount(0);
  await expect(content(page)).toContainText(`![[${alpha}|Alpha]]`);
  await select(page, 1);
  await expect(boxes(page)).toHaveCount(1);
});

test("Show as link removes the ! in one undo step", async ({ page }) => {
  await page.getByTestId("mode-formatted").click();
  await page.getByTestId("note-embed-unembed").click();
  await expect.poll(() => value(page)).toBe(`# Beta\n\n[[${alpha}|Alpha]]\n\nafter\n`);
  await expect(boxes(page)).toHaveCount(0);
  await content(page).click();
  await page.keyboard.press("Control+z");
  await expect.poll(() => value(page)).toBe(`# Beta\n\n![[${alpha}|Alpha]]\n\nafter\n`);
});

test("a note that embeds itself, and a missing note, show their reason", async ({ page }) => {
  await page.getByTestId("mode-formatted").click();
  await setBody(page, beta, `# Beta\n\n![[${beta}]]\n\n![[01JFD3Q8ZK7W2N5V9XGMRT4B6C]]\n`);
  await expect.poll(() => value(page)).toContain("01JFD3Q8ZK7W2N5V9XGMRT4B6C");
  // Where the caret lands after the outside write differs per engine; a box hides while the caret is on its line (by
  // design), so park the caret on the heading before counting boxes.
  await select(page, 1);
  await expect(boxes(page)).toHaveCount(2);
  await expect(boxes(page).nth(0)).toHaveAttribute("data-state", "loop");
  await expect(boxes(page).nth(1)).toHaveAttribute("data-state", "missing");
  await expect(boxes(page).nth(1)).toContainText("not found");
});

test("the box follows a change of the embedded note", async ({ page }) => {
  await page.getByTestId("mode-formatted").click();
  await expect(boxes(page)).toContainText("Alpha line one");
  await setBody(page, alpha, "# Alpha\n\nAlpha line two\n");
  await expect(boxes(page)).toContainText("Alpha line two");
  await expect(boxes(page)).not.toContainText("line one");
});

test("an embedded note's own embeds are drawn inside it, nested notes in order", async ({
  page,
}) => {
  const gamma = await newNote(page, "# Gamma\n\nGamma text\n");
  await setBody(page, alpha, `# Alpha\n\nAlpha line one\n\n![[${gamma}|Gamma]]\n\ntail\n`);
  const b = beta;
  await page.locator("[data-testid=note-row]").filter({ hasText: "Beta" }).click();
  await expect(current(page)).toContainText("Beta");
  await page.getByTestId("mode-formatted").click();
  await expect(boxes(page)).toContainText("Gamma text");
  const text = (await boxes(page).innerText()).replace(/\s+/g, " ");
  expect(text.indexOf("Alpha line one")).toBeLessThan(text.indexOf("Gamma text"));
  expect(text.indexOf("Gamma text")).toBeLessThan(text.indexOf("tail"));
  expect(b).toBe(beta);
});

test("the backlinks panel lists the note that embeds the open note", async ({ page }) => {
  await page.getByRole("menuitem", { name: "View", exact: true }).click();
  await page.getByRole("menuitemcheckbox", { name: "Show backlinks" }).click();
  await page.locator("[data-testid=note-row]").filter({ hasText: "Alpha" }).click();
  await expect(page.getByTestId("backlink")).toHaveCount(1);
  await expect(page.getByTestId("backlink")).toContainText("Beta");
});

test("Embed note writes an embed line from the picker; the toggle switches a link and an embed", async ({
  page,
}) => {
  await page.getByTestId("mode-markdown").click();
  await content(page).click();
  await page.keyboard.press("Control+End");
  await page.getByRole("menuitem", { name: "Insert", exact: true }).click();
  await page.getByRole("menuitem", { name: "Embed note (show inline)…" }).click();
  const picker = page.getByTestId("note-picker");
  await expect(picker).toBeVisible();
  await expect(page.getByTestId("note-picker-embed")).toBeChecked();
  await picker.getByTestId("note-picker-item").filter({ hasText: "Alpha" }).click();
  await expect.poll(() => value(page)).toContain(`after\n![[${alpha}|Alpha]]`);

  await setBodyAndOpen(page, `# Beta\n\nsee [[${alpha}|Alpha]]\n\n[[${alpha}|Alone]]\n`);
  const caretIn = "# Beta\n\nsee [[".length + 3;
  await select(page, caretIn);
  await runCommand(page, "Toggle link / embed");
  await expect.poll(() => value(page)).toContain(`see ![[${alpha}|Alpha]]`);
  await expect(page.getByTestId("toast")).toContainText("alone on its line");
  await runCommand(page, "Toggle link / embed");
  await expect.poll(() => value(page)).toContain(`see [[${alpha}|Alpha]]`);
});

async function setBodyAndOpen(page: Page, body: string): Promise<void> {
  await page.evaluate(
    (t) => (window as unknown as { __postapadEditor: Editor }).__postapadEditor.setValue(t),
    body,
  );
  await expect.poll(() => value(page)).toContain("Alone");
}

async function runCommand(page: Page, name: string): Promise<void> {
  const mod = (await page.evaluate(() => /Mac/i.test(navigator.platform))) ? "Meta" : "Control";
  await content(page).focus();
  await page.keyboard.press(`${mod}+Shift+P`);
  await page.getByTestId("command-palette").getByRole("combobox").fill(name);
  await page.keyboard.press("Enter");
  // The palette must be gone before the next shortcut, or that shortcut lands on the closing dialog.
  await expect(page.getByTestId("command-palette")).toBeHidden();
}

async function compose(cdp: CDPSession, steps: readonly string[]): Promise<void> {
  for (const step of steps)
    await cdp.send("Input.imeSetComposition", {
      text: step,
      selectionStart: step.length,
      selectionEnd: step.length,
    });
  await cdp.send("Input.insertText", { text: steps[steps.length - 1]! });
}

for (const mode of ["formatted", "full"] as const) {
  test(`${mode}: Korean composition on the line after a box is neither dropped nor doubled`, async ({
    page,
    browserName,
  }) => {
    test.skip(browserName !== "chromium", "IME events are driven through the Chromium protocol");
    await page.getByTestId(`mode-${mode}`).click();
    await expect(boxes(page)).toHaveCount(1);
    const text = `# Beta\n\n![[${alpha}|Alpha]]\n\n`;
    await page.evaluate(
      (t) => (window as unknown as { __postapadEditor: Editor }).__postapadEditor.setValue(t),
      text,
    );
    await expect(boxes(page)).toHaveCount(1);
    await content(page).focus(); // focus first: a native focus() after a programmatic selection can move the caret in WebKit
    await select(page, text.length);
    const cdp = await page.context().newCDPSession(page);
    await compose(cdp, ["ㅎ", "하", "한", "한ㄱ", "한그", "한글"]);
    await expect.poll(() => value(page)).toBe(`${text}한글`);
    await expect(boxes(page)).toHaveCount(1);
    // A composition left open while the note is changed from outside still commits once.
    await cdp.send("Input.imeSetComposition", {
      text: "ㅇ",
      selectionStart: 1,
      selectionEnd: 1,
    });
    await setBody(page, alpha, "# Alpha\n\nchanged\n");
    await cdp.send("Input.insertText", { text: "응" });
    await expect.poll(() => value(page)).toBe(`${text}한글응`);
    await expect(boxes(page)).toContainText("changed");
  });
}
