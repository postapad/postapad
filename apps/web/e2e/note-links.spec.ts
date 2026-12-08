import type { Page } from "@playwright/test";
import { expect, test } from "./fixtures";

// Note links in the editor: `[[` autocomplete, the "Link to note" button and its other entry points, link chips in
// Formatted and WYSIWYG views, Ctrl/Cmd+click, a double click or the Open button beside a selected chip opens
// (with a trail back to the note left), a toast for a link that
// points nowhere, a quote in a new note, Korean IME next to the autocomplete list, and byte-exact text across
// mode switches.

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
const setValue = (page: Page, text: string) =>
  page.evaluate(
    (t) => (window as unknown as { __postapadEditor: Editor }).__postapadEditor.setValue(t),
    text,
  );
const selection = (page: Page) =>
  page.evaluate(() =>
    (window as unknown as { __postapadEditor: Editor }).__postapadEditor.getSelection(),
  );
const content = (page: Page) => page.locator(".editor-host .cm-content");
const current = (page: Page) =>
  page.locator("[data-testid=note-row] .note-open[aria-current=true]");

/** The modifier that opens a link: Cmd on a Mac, Ctrl elsewhere. */
async function openModifier(page: Page): Promise<"Meta" | "Control"> {
  return (await page.evaluate(() => /Mac/i.test(navigator.platform))) ? "Meta" : "Control";
}

async function newNote(page: Page, body: string): Promise<string> {
  const before = await page.locator("[data-testid=note-row]").count();
  await page.getByTestId("new-note").click();
  await expect(page.getByTestId("note-row")).toHaveCount(before + 1);
  const ids = await page.evaluate(() =>
    (globalThis as unknown as { __postapadTest: Hook }).__postapadTest.ids(),
  );
  const id = ids[ids.length - 1]!;
  await page.evaluate(
    ([i, b]) => (globalThis as unknown as { __postapadTest: Hook }).__postapadTest.setBody(i!, b!),
    [id, body],
  );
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
  alpha = await newNote(page, "# Alpha\n");
  beta = await newNote(page, "# Beta\n");
  await expect(current(page)).toContainText("Beta");
  await expect.poll(() => value(page)).toBe("# Beta\n");
  await expect(content(page)).toHaveAttribute("contenteditable", "true");
});

test("typing [[ lists notes, narrows as you type, and Enter inserts an id link", async ({
  page,
}) => {
  await content(page).click();
  await page.keyboard.press("Control+End");
  await page.keyboard.type("see [[");
  const items = page.locator("[data-testid=link-complete-item]:not([data-create])");
  await expect(items).toHaveCount(1); // the open note is not offered
  await page.keyboard.type("alp");
  await expect(items).toHaveCount(1);
  await expect(items.first()).toContainText("Alpha");
  await page.keyboard.press("Enter");
  await expect(items).toHaveCount(0);
  await expect.poll(() => value(page)).toBe(`# Beta\nsee [[${alpha}|Alpha]]`);
  await page.keyboard.type("!");
  await expect.poll(() => value(page)).toBe(`# Beta\nsee [[${alpha}|Alpha]]!`);
});

test("Esc closes the list and Enter then adds a line; a click picks a note", async ({ page }) => {
  await content(page).click();
  await page.keyboard.press("Control+End");
  await page.keyboard.type("[[");
  await expect(page.getByTestId("link-complete-item")).toHaveCount(1);
  await page.keyboard.press("Escape");
  await expect(page.getByTestId("link-complete-item")).toHaveCount(0);
  await page.keyboard.press("Enter");
  await expect.poll(() => value(page)).toBe("# Beta\n[[\n");
  await setValue(page, "# Beta\n");
  await content(page).click();
  await page.keyboard.press("Control+End");
  await page.keyboard.type("[[");
  await page.getByTestId("link-complete-item").first().click();
  await expect.poll(() => value(page)).toBe(`# Beta
[[${alpha}|Alpha]]`);
});

test("the Link to note button, Insert menu, palette and the link chord all open the picker", async ({
  page,
}) => {
  const mod = await openModifier(page);
  const picker = page.getByTestId("note-picker");
  await content(page).click();
  await page.keyboard.press("Control+End");

  await page.getByTestId("link-note").click();
  await expect(picker).toBeVisible();
  await page.keyboard.press("Escape");
  await expect(picker).toBeHidden();

  await page.getByRole("menuitem", { name: "Insert", exact: true }).click();
  await page.getByRole("menuitem", { name: "Link to note" }).click();
  await expect(picker).toBeVisible();
  await page.keyboard.press("Escape");
  await expect(picker).toBeHidden();

  await page.keyboard.press(`${mod}+Shift+P`);
  await page.getByTestId("command-palette").getByRole("combobox").fill("link to");
  await page.keyboard.press("Enter");
  await expect(picker).toBeVisible();
  await page.keyboard.press("Escape");
  await expect(picker).toBeHidden();

  // Alt+K (Cmd+Shift+K on a Mac); Chromium also keeps the older Ctrl+Shift+K.
  await content(page).click();
  await page.keyboard.press(mod === "Meta" ? "Meta+Shift+K" : "Alt+KeyK");
  await expect(picker).toBeVisible();
  await page.keyboard.press("Escape");
  await expect(picker).toBeHidden();
  await content(page).click();
  await page.keyboard.press(`${mod}+Shift+K`);
  await expect(picker).toBeVisible();
  // Nothing was written by the cancelled pickers.
  await page.keyboard.press("Escape");
  expect(await value(page)).toBe("# Beta\n");
});

test("the button inserts a link at the caret; selected words become its text", async ({ page }) => {
  await content(page).click();
  await page.keyboard.press("Control+End");
  await page.keyboard.type("read ");
  await page.getByTestId("link-note").click();
  await page.getByTestId("note-picker-input").fill("alp");
  await page.getByTestId("note-picker-item").first().click();
  await expect(page.getByTestId("note-picker")).toBeHidden();
  await expect.poll(() => value(page)).toBe(`# Beta\nread [[${alpha}|Alpha]]`);
  // Typing continues right after the link: the editor has the focus back.
  await page.keyboard.type("!");
  await expect.poll(() => value(page)).toBe(`# Beta\nread [[${alpha}|Alpha]]!`);

  await setValue(page, "# Beta\nthe plan here\n");
  await page.evaluate(() =>
    (window as unknown as { __postapadEditor: Editor }).__postapadEditor.setSelection(7, 15),
  );
  await page.getByTestId("link-note").click();
  await page.getByTestId("note-picker-input").fill("alp");
  await page.keyboard.press("Enter");
  await expect.poll(() => value(page)).toBe(`# Beta\n[[${alpha}|the plan]] here\n`);
});

for (const mode of ["formatted", "full"] as const) {
  test(`${mode} view: a click selects the chip and shows Open beside it; a double click, Open or Ctrl/Cmd+click follows the link; the trail goes back`, async ({
    page,
  }) => {
    const mod = await openModifier(page);
    const text = `# Beta\nsee [[${alpha}|Alpha note]] end\n`;
    // Stored (not only shown): the trail goes away from this note and back to it.
    await page.evaluate(
      ([id, body]) => {
        const hook = (globalThis as unknown as { __postapadTest: Hook }).__postapadTest;
        return hook.setBody(
          hook.ids().find((i) => i.toUpperCase() === id)!,
          body!,
        );
      },
      [beta, text],
    );
    await expect.poll(() => value(page)).toBe(text);
    await page.getByTestId(`mode-${mode}`).click();
    const chip = page.locator(".cm-md-notelink").first();
    await expect(chip).toBeVisible();
    await expect(chip).toContainText("Alpha note");
    // Markers are hidden (full view always; Formatted view while the caret is elsewhere).
    if (mode === "full") await expect(content(page)).not.toContainText("[[");
    const url = page.url();
    const open = page.getByTestId("link-open");
    const trail = page.getByTestId("link-trail");

    // Put the caret in the body first (the first press in an editor that was not clicked yet settles focus).
    await page.locator(".cm-line", { hasText: "see" }).click({ position: { x: 6, y: 6 } });
    await expect(open).toHaveCount(0);
    await chip.click(); // plain click: the whole link is selected as an object, and Open shows beside it
    await expect(current(page)).toContainText("Beta");
    const whole = await selection(page);
    expect(text.slice(whole.from, whole.to)).toBe(`[[${alpha}|Alpha note]]`);
    await expect(open).toBeVisible();
    const c = (await chip.boundingBox())!;
    const o = (await open.boundingBox())!;
    expect(o.x).toBeGreaterThanOrEqual(c.x + c.width - 2); // to the right of the chip
    expect(Math.abs(o.y + o.height / 2 - (c.y + c.height / 2))).toBeLessThan(c.height); // on its line
    await expect(trail).toHaveCount(0);

    await open.click();
    await expect(current(page)).toContainText("Alpha");
    await expect.poll(() => value(page)).toBe("# Alpha\n");
    await expect(page.getByTestId("link-trail-crumb")).toHaveText(["Beta"]);
    await expect(page.getByTestId("link-trail-current")).toHaveText("Alpha");
    await page.getByTestId("link-trail-back").click();
    await expect(current(page)).toContainText("Beta");
    await expect.poll(() => value(page)).toBe(text);
    await expect(trail).toHaveCount(0);

    await chip.dblclick(); // a double click follows the link
    await expect(current(page)).toContainText("Alpha");
    await expect(page.getByTestId("link-trail-crumb")).toHaveText(["Beta"]);
    await page.getByTestId("link-trail-crumb").click(); // a crumb goes back too
    await expect(current(page)).toContainText("Beta");
    await expect(trail).toHaveCount(0);
    await expect.poll(() => value(page)).toBe(text); // following and going back never change the text

    await chip.click({ modifiers: [mod] });
    await expect(current(page)).toContainText("Alpha");
    await expect(trail).toBeVisible();
    // Opening a note any other way ends the trail.
    await page.locator("[data-testid=note-row] .note-open", { hasText: "Beta" }).click();
    await expect(current(page)).toContainText("Beta");
    await expect(trail).toHaveCount(0);
    expect(page.url()).toBe(url);
    expect(page.context().pages()).toHaveLength(1);
  });
}

test("a link to nowhere or to a trashed note shows a message instead of opening", async ({
  page,
}) => {
  const mod = await openModifier(page);
  await setValue(page, "# Beta\n[[01HZZZZZZZZZZZZZZZZZZZZZZZ|gone]] and [[No such title]]\n");
  await page.getByTestId("mode-full").click();
  const chips = page.locator(".cm-md-notelink");
  await expect(chips).toHaveCount(2);
  await expect(page.locator(".cm-md-notelink-missing")).toHaveCount(2);
  await chips.first().click({ modifiers: [mod] });
  await expect(page.getByTestId("toast")).toContainText("No note matches this link.");
  await expect(current(page)).toContainText("Beta");
  await chips.nth(1).click({ modifiers: [mod] });
  await expect(page.getByTestId("toast")).toContainText("No note “No such title” yet.");
});

test("the stored text is byte-exact across every mode switch (CRLF, table, quote, links)", async ({
  page,
}) => {
  const text =
    `# Beta\r\nsee [[${alpha}|Alpha]] and [[${alpha}]] and [[Alpha]]\r\n\r\n` +
    `| a | b |\r\n|---|---|\r\n| x | [[${alpha}\\|Alpha]] |\r\n\r\n` +
    `> [[${alpha}|Alpha]]\r\n> quoted words\r\n\r\ncomment [[${alpha}|a \\[b\\]]]\r\n`;
  await setValue(page, text);
  for (const m of ["formatted", "full", "markdown", "full", "formatted", "markdown"] as const) {
    await page.getByTestId(`mode-${m}`).click();
    await expect(page.getByTestId("editor")).toHaveAttribute("data-mode", m);
    expect(await value(page)).toBe(text);
  }
});

test("quote selection in a new note copies the text with a link and leaves the source alone", async ({
  page,
}) => {
  await content(page).click();
  await page.keyboard.press("Control+End");
  await page.keyboard.type("first line\nsecond line\n");
  await expect.poll(() => value(page)).toBe("# Beta\nfirst line\nsecond line\n");
  await page.evaluate(() =>
    (window as unknown as { __postapadEditor: Editor }).__postapadEditor.setSelection(7, 29),
  );
  await page.getByRole("menuitem", { name: "Insert", exact: true }).click();
  await page.getByRole("menuitem", { name: "Quote selection in a new note" }).click();
  await expect(page.getByTestId("note-row")).toHaveCount(3);
  await expect.poll(() => value(page)).toBe(`> [[${beta}|Beta]]\n> first line\n> second line\n\n`);
  // The caret waits in the empty place for the comment.
  await expect
    .poll(async () => (await selection(page)).from)
    .toBe(`> [[${beta}|Beta]]\n> first line\n> second line\n\n`.length);
  await page.keyboard.type("My comment");
  await expect.poll(() => value(page)).toMatch(/\n\nMy comment$/);
  // The quoted note is unchanged.
  const readSource = () =>
    page.evaluate(
      (id) =>
        (
          globalThis as unknown as { __postapadTest: { text(i: string): Promise<string> } }
        ).__postapadTest.text(id),
      beta,
    );
  await expect.poll(readSource).toMatch(/# Beta\nfirst line\nsecond line\n$/);
});

test("Korean composition next to the list: nothing re-ranks mid-composition, no lost or doubled text", async ({
  page,
  browserName,
}) => {
  test.skip(browserName !== "chromium", "IME events are driven through the Chromium protocol");
  const hangul = await newNote(page, "# 한글 메모\n");
  await page.getByTestId("note-row").filter({ hasText: "Beta" }).click();
  await expect.poll(() => value(page)).toBe("# Beta\n");
  const cdp = await page.context().newCDPSession(page);
  await content(page).click();
  await page.keyboard.press("Control+End");
  await page.keyboard.type("[[");
  const items = page.locator("[data-testid=link-complete-item]:not([data-create])");
  await expect(items).toHaveCount(2);
  for (const step of ["ㅎ", "하", "한", "한ㄱ", "한그", "한글"])
    await cdp.send("Input.imeSetComposition", {
      text: step,
      selectionStart: step.length,
      selectionEnd: step.length,
    });
  await expect(items).toHaveCount(2); // frozen while composing
  await cdp.send("Input.insertText", { text: "한글" });
  await expect(items).toHaveCount(1); // follows the committed text
  await page.keyboard.press("Enter");
  await expect.poll(() => value(page)).toBe(`# Beta\n[[${hangul}|한글 메모]]`);
});

const readText = (page: Page, id: string) =>
  page.evaluate(
    (i) =>
      (
        globalThis as unknown as { __postapadTest: { text(i: string): Promise<string> } }
      ).__postapadTest.text(i),
    id,
  );

test("renaming a note offers Update link texts; only links showing the old title change", async ({
  page,
}) => {
  const gamma = await newNote(page, `# Gamma\n[[${alpha}|Alpha]] and [[${alpha}|mine]]\n`);
  await page.getByTestId("note-row").filter({ hasText: "Alpha" }).click();
  await expect.poll(() => value(page)).toBe("# Alpha\n");
  await content(page).click();
  await page.evaluate(() =>
    (window as unknown as { __postapadEditor: Editor }).__postapadEditor.setSelection(2, 7),
  );
  await page.keyboard.type("Alpha renamed");
  const toast = page.getByTestId("toast");
  await expect(toast).toContainText("still show the old title", { timeout: 20_000 });
  // Nothing was rewritten by the rename itself.
  expect(await readText(page, gamma)).toContain(`[[${alpha}|Alpha]]`);
  await page.getByTestId("toast-action").click();
  const dialog = page.getByTestId("linktexts-dialog");
  await expect(dialog).toBeVisible();
  await expect(page.getByTestId("linktexts-list")).toContainText("Gamma");
  await page.getByTestId("linktexts-dialog-cancel").click();
  expect(await readText(page, gamma)).toContain(`[[${alpha}|Alpha]]`);
  // The Notes menu offers it again.
  await page.getByRole("menuitem", { name: "Notes", exact: true }).click();
  await page.getByRole("menuitem", { name: "Update link texts" }).click();
  await expect(dialog).toBeVisible();
  await page.getByTestId("linktexts-dialog-confirm").click();
  await expect(dialog).toBeHidden();
  await expect
    .poll(() => readText(page, gamma))
    .toContain(`[[${alpha}|Alpha renamed]] and [[${alpha}|mine]]`);
});

test("Convert title link to ID link rewrites the link at the caret, and all of them", async ({
  page,
}) => {
  await setValue(page, "# Beta\nsee [[Alpha]] and [[Alpha|shown]] and [[Nowhere]]\n");
  await page.evaluate(() =>
    (window as unknown as { __postapadEditor: Editor }).__postapadEditor.setSelection(12),
  );
  await page.getByRole("menuitem", { name: "Insert", exact: true }).click();
  await page.getByRole("menuitem", { name: "Convert title link to ID link", exact: true }).click();
  await expect
    .poll(() => value(page))
    .toBe(`# Beta\nsee [[${alpha}|Alpha]] and [[Alpha|shown]] and [[Nowhere]]\n`);
  await page.getByRole("menuitem", { name: "Insert", exact: true }).click();
  await page.getByRole("menuitem", { name: /Convert all title links/ }).click();
  await expect
    .poll(() => value(page))
    .toBe(`# Beta\nsee [[${alpha}|Alpha]] and [[${alpha}|shown]] and [[Nowhere]]\n`);
  await page.keyboard.press("Control+z");
  await expect
    .poll(() => value(page))
    .toBe(`# Beta\nsee [[${alpha}|Alpha]] and [[Alpha|shown]] and [[Nowhere]]\n`);
});

test("a shared title opens the picker when converting", async ({ page }) => {
  const twin = await newNote(page, "# Alpha\n");
  await page.getByTestId("note-row").filter({ hasText: "Beta" }).click();
  await expect.poll(() => value(page)).toBe("# Beta\n");
  await setValue(page, "# Beta\n[[Alpha]]\n");
  await page.evaluate(() =>
    (window as unknown as { __postapadEditor: Editor }).__postapadEditor.setSelection(10),
  );
  await page.getByRole("menuitem", { name: "Insert", exact: true }).click();
  await page.getByRole("menuitem", { name: "Convert title link to ID link", exact: true }).click();
  await expect(page.getByTestId("note-picker")).toBeVisible();
  await page.getByTestId("note-picker-item").first().click();
  await expect.poll(() => value(page)).toMatch(/^# Beta\n\[\[[0-9A-Z]{26}\|Alpha\]\]\n$/);
  expect([alpha, twin]).toContain((await value(page)).match(/[0-9A-Z]{26}/)![0]);
});

test("full view: Backspace and Delete never take the hidden part of a link", async ({ page }) => {
  const text = `# Beta\nxy[[${alpha}|Alpha]]z\n`;
  await setValue(page, text);
  await page.getByTestId("mode-full").click();
  await expect(page.locator(".cm-md-notelink")).toHaveCount(1);
  await content(page).click();
  const at = text.indexOf("Alpha");
  const setSel = (n: number) =>
    page.evaluate(
      (p) => (window as unknown as { __postapadEditor: Editor }).__postapadEditor.setSelection(p),
      n,
    );
  await setSel(at);
  await page.keyboard.press("Backspace");
  await expect.poll(() => value(page)).toBe(`# Beta\nx[[${alpha}|Alpha]]z\n`);
  await setSel(at - 1);
  await page.keyboard.press("Control+Backspace");
  expect(await value(page)).toContain(`[[${alpha}|Alpha]]z`);
  // Select the link text and some text before it, then delete: the link text goes with its whole link.
  const now = await value(page);
  const end = now.indexOf("]]z");
  await page.evaluate(
    ([f, t]) =>
      (window as unknown as { __postapadEditor: Editor }).__postapadEditor.setSelection(f!, t!),
    [now.indexOf("Alpha"), end],
  );
  await page.keyboard.press("Backspace");
  await expect.poll(() => value(page)).not.toContain("[[");
});

test("a link with no text shows the target's title; the stored text stays", async ({ page }) => {
  const text = `# Beta\nsee [[${alpha}]] end\n`;
  await setValue(page, text);
  await page.getByTestId("mode-full").click();
  const chip = page.locator(".cm-md-notelink").first();
  await expect(chip).toHaveText("Alpha");
  expect(await value(page)).toBe(text);
  await page.getByTestId("mode-markdown").click();
  expect(await value(page)).toBe(text);
});

test("Ctrl/Cmd+click on a link to a trashed note offers Restore and open", async ({ page }) => {
  const mod = await openModifier(page);
  await page.getByTestId("note-row").filter({ hasText: "Alpha" }).click();
  await expect.poll(() => value(page)).toBe("# Alpha\n");
  await page.keyboard.press(`${mod}+Shift+P`);
  await page.getByTestId("command-palette").getByRole("combobox").fill("move note to trash");
  await page.keyboard.press("Enter");
  await expect(page.getByTestId("note-row").filter({ hasText: "Alpha" })).toHaveCount(0);
  await page.getByTestId("note-row").filter({ hasText: "Beta" }).click();
  await expect.poll(() => value(page)).toBe("# Beta\n");
  await setValue(page, `# Beta\n[[${alpha}|gone note]]\n`);
  await page.getByTestId("mode-full").click();
  await page
    .locator(".cm-md-notelink")
    .first()
    .click({ modifiers: [mod] });
  await expect(page.getByTestId("toast")).toContainText("in the Trash");
  await page.getByTestId("toast-action").click();
  await expect(current(page)).toContainText("Alpha");
});
