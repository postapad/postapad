import type { CDPSession, Page } from "@playwright/test";
import { expect, test } from "./fixtures";

// Fast typing and Backspace in every editor mode: keys sent back to back (no delay) give the same text as the same
// keys sent one at a time, across block prefixes and after an IME commit. No Backspace is ever lost.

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
const select = (page: Page, at: number) =>
  page.evaluate(
    (p) => (window as unknown as { __postapadEditor: Hook }).__postapadEditor.setSelection(p),
    at,
  );
const content = (page: Page) => page.locator(".editor-host .cm-content");
const settle = (page: Page) =>
  page.evaluate(
    () => new Promise<void>((r) => requestAnimationFrame(() => requestAnimationFrame(() => r()))),
  );

// Two frames, then the text, in one round trip: the one-at-a-time pass makes ~65 presses, and each extra round trip
// costs far more on a loaded CI WebKit than the keystroke does.
const settledValue = (page: Page) =>
  page.evaluate(
    () =>
      new Promise<string>((r) =>
        requestAnimationFrame(() =>
          requestAnimationFrame(() =>
            r((window as unknown as { __postapadEditor: Hook }).__postapadEditor.getValue()),
          ),
        ),
      ),
  );

const MODES = ["markdown", "formatted", "full"] as const;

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

async function useMode(page: Page, mode: (typeof MODES)[number]) {
  await page.getByTestId(`mode-${mode}`).click();
  if (mode === "full") await expect(page.locator(".cm-full")).toHaveCount(1);
}

/** Backspace `n` times from the end of `text`, back to back or one at a time; returns each resulting text. */
async function backspaces(page: Page, text: string, n: number, slow: boolean): Promise<string[]> {
  await setValue(page, text);
  await content(page).click();
  await select(page, text.length);
  await settle(page);
  const seen: string[] = [];
  for (let i = 0; i < n; i++) {
    await page.keyboard.press("Backspace");
    if (slow) seen.push(await settledValue(page));
  }
  await settle(page);
  if (!slow) seen.push(await value(page));
  return seen;
}

const DOCS = [
  "## Heading\n- item one\n- [ ] task\n> quote\n1. num\nplain **bold** end",
  "intro\n\n> > nested *em*\n\n  - deep\n\n# H1\nlast",
  "a\r\n- b\r\n> c\r\n",
];

for (const mode of MODES) {
  for (const [i, doc] of DOCS.entries()) {
    test(`${mode}: back-to-back Backspace equals one-at-a-time (doc ${i})`, async ({ page }) => {
      // About 8 s alone but over 30 s on a loaded CI WebKit (no slowdown: same time before and after the
      // hand-off change); it makes two passes of one round trip per key, so give it the longer limit.
      test.slow();
      await useMode(page, mode);
      const n = doc.length + 2;
      const slow = await backspaces(page, doc, n, true);
      // Every press changes the text until it is empty: no Backspace is swallowed.
      let prev = doc;
      const stuck: number[] = [];
      slow.forEach((v, k) => {
        if (v === prev && v !== "") stuck.push(k);
        prev = v;
      });
      expect(stuck, `swallowed Backspace presses in ${mode}: ${JSON.stringify(slow)}`).toEqual([]);
      const fast = await backspaces(page, doc, n, false);
      expect(fast[0]).toBe(slow[slow.length - 1]);
    });
  }

  test(`${mode}: typing with no delay, then Backspace with no delay`, async ({ page }) => {
    await useMode(page, mode);
    await setValue(page, "");
    await content(page).click();
    await page.keyboard.type("alpha beta gamma\n- one two\n> quoted text", { delay: 0 });
    for (let i = 0; i < 9; i++) await page.keyboard.press("Backspace");
    await page.keyboard.type("x", { delay: 0 });
    await settle(page);
    // Enter continues the list, so the quote is typed inside it (escaped where full mode keeps it text).
    const q = mode === "full" ? "\\> qux" : "> qux";
    expect(await value(page)).toBe(`alpha beta gamma\n- one two\n- ${q}`);
  });

  for (const typed of [
    "```",
    "``",
    "- ",
    "* ",
    "# ",
    "## ",
    "> ",
    "1. ",
    "**",
    "~~",
    "`",
    "[ ]",
    "- [ ] ",
    "|",
  ]) {
    test(`${mode}: Backspace right after typing ${JSON.stringify(typed)} on a new line`, async ({
      page,
    }) => {
      await useMode(page, mode);
      await setValue(page, "top\n\n");
      await content(page).click();
      await select(page, 5);
      await page.keyboard.type(typed, { delay: 0 });
      // Every press deletes something; full mode removes a block prefix in one press (E-2).
      let prev = await value(page);
      const seq = [prev];
      for (let i = 0; i < typed.length && prev !== "top\n\n"; i++) {
        await page.keyboard.press("Backspace");
        await settle(page);
        const now = await value(page);
        seq.push(now);
        expect(now, `press ${i + 1}: ${JSON.stringify(seq)}`).not.toBe(prev);
        prev = now;
      }
      expect(prev, JSON.stringify(seq)).toBe("top\n\n");
      // Then typing goes on as usual.
      await page.keyboard.type("ok", { delay: 0 });
      await settle(page);
      expect(await value(page)).toBe("top\n\nok");
    });
  }
}

// In full mode a `-` typed right below a paragraph line would be a setext underline: while it is being typed the
// paragraph is not drawn as a heading, the typed line stays visible, and Backspace removes one character.
test("full: Backspace after `- ` typed right below a paragraph removes only the space", async ({
  page,
}) => {
  await useMode(page, "full");
  await setValue(page, "top\n");
  await content(page).click();
  await select(page, 4);
  await page.keyboard.type("- ", { delay: 0 });
  await settle(page);
  expect(await value(page)).toBe("top\n- ");
  await expect(page.locator(".cm-md-h2, .cm-md-setext")).toHaveCount(0);
  await expect(page.locator(".cm-line", { hasText: "-" })).toHaveCount(1);
  await page.keyboard.press("Backspace");
  await settle(page);
  expect(await value(page)).toBe("top\n-");
  await page.keyboard.press("Backspace");
  await settle(page);
  expect(await value(page)).toBe("top\n");
  // A list item typed under the paragraph is a list item.
  await page.keyboard.type("- item", { delay: 0 });
  await settle(page);
  expect(await value(page)).toBe("top\n- item");
  await expect(page.locator(".cm-md-h2, .cm-md-setext")).toHaveCount(0);
});

async function compose(cdp: CDPSession, steps: readonly string[]) {
  for (const step of steps)
    await cdp.send("Input.imeSetComposition", {
      text: step,
      selectionStart: step.length,
      selectionEnd: step.length,
    });
  await cdp.send("Input.insertText", { text: steps[steps.length - 1]! });
}

for (const mode of MODES) {
  for (const [name, doc] of [
    ["plain line", "abc "],
    ["list item", "- abc "],
    ["quote", "> abc "],
    ["heading", "## abc "],
    ["after bold", "**abc** "],
  ] as const) {
    test(`${mode}: Backspace right after an IME commit (${name})`, async ({
      page,
      browserName,
    }) => {
      test.skip(browserName !== "chromium", "IME events are driven through the Chromium protocol");
      await useMode(page, mode);
      const cdp = await page.context().newCDPSession(page);
      await setValue(page, doc);
      await content(page).click();
      await select(page, doc.length);
      await compose(cdp, ["ㅎ", "하", "한"]);
      await compose(cdp, ["ㄱ", "그", "글"]);
      // Immediately: no wait for the deferred decoration refresh.
      await page.keyboard.press("Backspace");
      await page.keyboard.press("Backspace");
      await page.keyboard.press("Backspace");
      await settle(page);
      expect(await value(page)).toBe(doc.slice(0, -1));
    });
  }
}

for (const mode of MODES) {
  test(`${mode}: typing and Backspace while a save is being written`, async ({ page }) => {
    await useMode(page, mode);
    await setValue(page, "");
    await content(page).click();
    let want = "";
    for (let round = 0; round < 4; round++) {
      await page.keyboard.type("word ", { delay: 0 });
      // A pause long enough for the debounced save to start, then keys again while it writes.
      await page.waitForTimeout(550);
      await page.keyboard.type("abcdef", { delay: 0 });
      for (let i = 0; i < 3; i++) await page.keyboard.press("Backspace");
      want += "word abc";
    }
    await settle(page);
    expect(await value(page)).toBe(want);
    await page.waitForTimeout(700);
    expect(await value(page)).toBe(want);
  });
}
