import type { CDPSession, Page } from "@playwright/test";
import { expect, test } from "./fixtures";

// Live co-editing and Korean IME (Chromium, real composition events through the DevTools protocol). The editor is
// bound to a live session whose other participant is an in-page peer (test hook, memory link). While the user
// composes, the peer inserts before the composing line, on it before the caret and after it: nothing the peer
// typed reaches the editor until the composition ends, no syllable is lost or doubled, the CRLF line endings stay,
// and afterwards both sides hold the same bytes. Undo then takes back only the user's own text.

interface EditorHook {
  getValue(): string;
  setValue(text: string): void;
  setSelection(from: number, to?: number): void;
}
interface CollabHook {
  start(): Promise<void>;
  peerInsert(at: number, text: string): void;
  peerIndexOf(needle: string): number;
  peerBody(): string;
  pending(): number;
  stop(): void;
}
type W = Record<string, unknown> & { __postapadEditor: EditorHook; __postapadCollab: CollabHook };

const value = (page: Page) =>
  page.evaluate(() => (window as unknown as W).__postapadEditor.getValue());
const setValue = (page: Page, text: string) =>
  page.evaluate((t) => (window as unknown as W).__postapadEditor.setValue(t), text);
const select = (page: Page, at: number) =>
  page.evaluate((p) => (window as unknown as W).__postapadEditor.setSelection(p), at);
const start = (page: Page) =>
  page.evaluate(() => (window as unknown as W).__postapadCollab.start());
const pending = (page: Page) =>
  page.evaluate(() => (window as unknown as W).__postapadCollab.pending());
const peerBody = (page: Page) =>
  page.evaluate(() => (window as unknown as W).__postapadCollab.peerBody());
/** The peer inserts `text` before the first `needle` of its text. */
const peerInsertBefore = (page: Page, needle: string, text: string) =>
  page.evaluate(
    ([n, t]) => {
      const c = (window as unknown as W).__postapadCollab;
      c.peerInsert(c.peerIndexOf(n!), t!);
    },
    [needle, text],
  );
const content = (page: Page) => page.locator(".editor-host .cm-content");

const setComposition = (cdp: CDPSession, text: string) =>
  cdp.send("Input.imeSetComposition", {
    text,
    selectionStart: text.length,
    selectionEnd: text.length,
  });

const TEXT = "첫 줄\r\n둘째 줄\r\n셋째 줄\r\n";
/** The text as editor positions count it (a line break is one position). */
const LINE_VIEW = TEXT.replace(/\r\n/g, "\n");

test.beforeEach(async ({ page, browserName }) => {
  test.skip(browserName !== "chromium", "IME events are driven through the Chromium protocol");
  await page.addInitScript(() => {
    (window as unknown as { __postapadE2E: boolean }).__postapadE2E = true;
  });
  await page.goto("/");
  await expect(content(page)).toBeVisible();
  await page.waitForFunction(() => "__postapadEditor" in window && "__postapadCollab" in window);
  await page.getByTestId("new-note").click();
  await expect(content(page)).toHaveAttribute("contenteditable", "true");
});

for (const mode of ["markdown", "formatted", "full"] as const) {
  test(`${mode}: remote edits wait for the end of a composition; nothing lost or doubled`, async ({
    page,
  }) => {
    await page.getByTestId(`mode-${mode}`).click();
    await setValue(page, TEXT);
    await start(page);
    const cdp = await page.context().newCDPSession(page);
    await content(page).click();
    await select(page, LINE_VIEW.indexOf("둘째") + 1); // between 둘 and 째

    await setComposition(cdp, "ㅎ");
    await peerInsertBefore(page, "첫 줄", "[앞]");
    await setComposition(cdp, "하");
    await peerInsertBefore(page, "둘", "[안]");
    await setComposition(cdp, "한");
    await peerInsertBefore(page, "셋째", "[뒤]");
    await setComposition(cdp, "한ㄱ");
    await setComposition(cdp, "한그");
    await setComposition(cdp, "한글");

    // Held back while composing: the editor shows none of the peer's text (the three updates wait as one item).
    expect(await pending(page)).toBe(1);
    expect(await value(page)).not.toContain("[");

    await cdp.send("Input.insertText", { text: "한글" });
    const want = "[앞]첫 줄\r\n[안]둘한글째 줄\r\n[뒤]셋째 줄\r\n";
    await expect.poll(() => value(page)).toBe(want);
    expect(await pending(page)).toBe(0);
    expect(await peerBody(page)).toBe(want);

    // Undo takes back the user's syllables only.
    await page.keyboard.press("ControlOrMeta+z");
    const undone = "[앞]첫 줄\r\n[안]둘째 줄\r\n[뒤]셋째 줄\r\n";
    await expect.poll(() => value(page)).toBe(undone);
    expect(await peerBody(page)).toBe(undone);
  });
}

test("a peer edit on the composing line lands next to the syllable, not inside it", async ({
  page,
}) => {
  await setValue(page, TEXT);
  await start(page);
  const cdp = await page.context().newCDPSession(page);
  await content(page).click();
  await select(page, LINE_VIEW.indexOf("둘째") + 2); // after 둘째
  for (const step of ["ㄱ", "가", "각"]) {
    await setComposition(cdp, step);
    await page.evaluate(() => {
      const c = (window as unknown as W).__postapadCollab;
      // Right after the composing range on the peer's side (the " 줄" of line 2).
      const body = c.peerBody();
      c.peerInsert(body.indexOf(" 줄", body.indexOf("둘째")), "!");
    });
  }
  await cdp.send("Input.insertText", { text: "각" });
  await expect.poll(() => pending(page)).toBe(0);
  const v = await value(page);
  expect(v.split("각").length - 1).toBe(1);
  expect(v.split("!").length - 1).toBe(3);
  expect(v).toMatch(/^첫 줄\r\n둘째각?!*각?!* 줄\r\n셋째 줄\r\n$/);
  expect(await peerBody(page)).toBe(v);
});

test("a composition whose end never arrives is released when the editor loses focus", async ({
  page,
}) => {
  await setValue(page, TEXT);
  await start(page);
  // The IME never reports the end: swallow compositionend before CodeMirror sees it.
  await page.evaluate(() =>
    window.addEventListener("compositionend", (e) => e.stopImmediatePropagation(), true),
  );
  const cdp = await page.context().newCDPSession(page);
  await content(page).click();
  await select(page, LINE_VIEW.indexOf("둘째") + 1);
  await setComposition(cdp, "ㅎ");
  await peerInsertBefore(page, "첫 줄", "[앞]");
  await peerInsertBefore(page, "셋째", "[뒤]");
  expect(await pending(page)).toBe(1);
  expect(await value(page)).not.toContain("[");

  await page.evaluate(() => (document.activeElement as HTMLElement).blur());
  // Within the 300 ms fallback the held updates are applied, once and in order; the composed text is kept once.
  await expect.poll(() => pending(page)).toBe(0);
  const v = await value(page);
  for (const t of ["[앞]", "[뒤]", "ㅎ"]) expect(v.split(t).length - 1).toBe(1);
  expect(await peerBody(page)).toBe(v);

  // Focus comes back and the IME goes on with the same composition (an update, no new start): remote edits wait
  // again until it is released.
  await content(page).focus();
  await content(page).evaluate((el) =>
    el.dispatchEvent(new CompositionEvent("compositionupdate", { data: "하", bubbles: true })),
  );
  await peerInsertBefore(page, "셋째", "[또]");
  expect(await pending(page)).toBe(1);
  expect(await value(page)).not.toContain("[또]");
  await page.evaluate(() => (document.activeElement as HTMLElement).blur());
  await expect.poll(() => pending(page)).toBe(0);
  const w = await value(page);
  expect(w.split("[또]").length - 1).toBe(1);
  expect(await peerBody(page)).toBe(w);
});
