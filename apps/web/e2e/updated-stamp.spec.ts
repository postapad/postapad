// The frontmatter `updated` value follows body edits once per edit session (blur, idle, page hidden, note switch,
// Ctrl/Cmd+S), never on every autosave and never during an IME composition (unless the page is hidden or going
// away); only its value bytes change.
import type { Page } from "@playwright/test";
import { expect, test } from "./fixtures";

interface Store {
  ids(): string[];
  text(id: string): Promise<string>;
  setText(id: string, text: string): Promise<void>;
}
interface Ed {
  getValue(): string;
}
const stored = (page: Page, id: string) =>
  page.evaluate(
    (i) => (globalThis as unknown as { __postapadTest: Store }).__postapadTest.text(i),
    id,
  );
const ids = (page: Page) =>
  page.evaluate(() => (globalThis as unknown as { __postapadTest: Store }).__postapadTest.ids());
const editorValue = (page: Page) =>
  page.evaluate(() => (window as unknown as { __postapadEditor: Ed }).__postapadEditor.getValue());
const content = (page: Page) => page.locator(".editor-host .cm-content");
const type = (page: Page, text: string) => page.keyboard.type(text, { delay: 30 });
const body = (full: string) => full.replace(/^---\r?\n[\s\S]*?\r?\n---\r?\n/, "");
const updatedOf = (full: string) => /^updated: (.*)$/m.exec(full)?.[1];
const blur = (page: Page) =>
  page.evaluate(() => (document.activeElement as HTMLElement | null)?.blur());

const OLD = "2020-01-02T03:04:05+00:00";
/** Local-offset date-time with whole seconds, as Postapad writes it. */
const STAMP = /^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d[+-]\d\d:\d\d$/;

async function open(page: Page): Promise<void> {
  await page.addInitScript(() => {
    (window as unknown as { __postapadE2E: boolean }).__postapadE2E = true;
  });
  await page.goto("/");
  await page.waitForFunction(() => "__postapadTest" in globalThis && "__postapadEditor" in window);
}

/** A new open note whose `updated` is an old value (so any bump is visible whatever the clock second). */
async function oldNote(page: Page): Promise<{ id: string; text: string }> {
  const before = new Set(await ids(page));
  await page.getByTestId("new-note").click();
  await expect(content(page)).toHaveAttribute("contenteditable", "true");
  await expect.poll(async () => (await ids(page)).length).toBe(before.size + 1);
  const id = (await ids(page)).find((i) => !before.has(i))!;
  const cur = await stored(page, id);
  const text = cur.replace(/^updated: .*$/m, `updated: ${OLD}`);
  await page.evaluate(
    ([i, t]) => (globalThis as unknown as { __postapadTest: Store }).__postapadTest.setText(i!, t!),
    [id, text],
  );
  await expect.poll(() => stored(page, id)).toBe(text);
  return { id, text };
}

/** Waits until the stored body is `b`, then returns the stored text. */
async function savedBody(page: Page, id: string, b: string): Promise<string> {
  await expect.poll(async () => body(await stored(page, id))).toBe(b);
  return stored(page, id);
}

/** `after` is `before` with the body replaced and only the `updated` value changed. */
function expectStamped(before: string, after: string, newBody: string): void {
  const value = updatedOf(after)!;
  expect(value).toMatch(STAMP);
  expect(value).not.toBe(OLD);
  const head = before.slice(0, before.length - body(before).length);
  expect(after).toBe(head.replace(`updated: ${OLD}`, `updated: ${value}`) + newBody);
}

test("autosave keeps updated; blur sets it once, changing only its value; undo still works", async ({
  page,
}) => {
  await open(page);
  const { id, text } = await oldNote(page);
  await content(page).click();
  await type(page, "abc 한글");
  let now = await savedBody(page, id, "abc 한글");
  await page.waitForTimeout(700); // past another debounce: still no bump
  now = await stored(page, id);
  expect(now).toBe(text + "abc 한글");
  await blur(page);
  await expect.poll(async () => updatedOf(await stored(page, id))).not.toBe(OLD);
  const after = await stored(page, id);
  expectStamped(text, after, "abc 한글");
  // A second blur without an edit writes nothing.
  await content(page).click();
  await blur(page);
  await page.waitForTimeout(700);
  expect(await stored(page, id)).toBe(after);
  // The undo history of the body survived the frontmatter write.
  await content(page).click();
  await page.keyboard.press("ControlOrMeta+z");
  await expect.poll(() => editorValue(page)).not.toBe("abc 한글");
  await expect.poll(async () => body(await stored(page, id))).toBe(await editorValue(page));
});

test("an edit that is undone by hand does not set updated", async ({ page }) => {
  await open(page);
  const { id, text } = await oldNote(page);
  await content(page).click();
  await type(page, "x");
  await savedBody(page, id, "x");
  await page.keyboard.press("Backspace");
  await savedBody(page, id, "");
  await blur(page);
  await page.waitForTimeout(800);
  expect(await stored(page, id)).toBe(text);
});

test("Korean composition then blur: updated is set only after compositionend", async ({ page }) => {
  await open(page);
  const { id, text } = await oldNote(page);
  await content(page).click();
  const fire = (t: string) =>
    page.evaluate(
      (name) =>
        document
          .querySelector(".editor-host .cm-content")!
          .dispatchEvent(new CompositionEvent(name, { bubbles: true, data: "" })),
      t,
    );
  await fire("compositionstart");
  await page.keyboard.insertText("한");
  await blur(page); // while composing: the session ends only after the composition does
  await page.waitForTimeout(1300);
  expect(updatedOf(await stored(page, id))).toBe(OLD);
  await fire("compositionend");
  await expect.poll(async () => updatedOf(await stored(page, id))).not.toBe(OLD);
  expectStamped(text, await savedBody(page, id, "한"), "한");
});

test("Ctrl/Cmd+S and pagehide end the session", async ({ page }) => {
  await open(page);
  const { id, text } = await oldNote(page);
  await content(page).click();
  await type(page, "saved");
  await page.keyboard.press("ControlOrMeta+s");
  await expect.poll(async () => updatedOf(await stored(page, id))).not.toBe(OLD);
  expectStamped(text, await stored(page, id), "saved");

  const second = await oldNote(page);
  await content(page).click();
  await type(page, "hidden");
  await page.evaluate(() => window.dispatchEvent(new Event("pagehide")));
  await expect.poll(async () => updatedOf(await stored(page, second.id))).not.toBe(OLD);
  expectStamped(second.text, await stored(page, second.id), "hidden");
});

test("the page hidden or closed in the middle of a composition still sets updated, with the composed text", async ({
  page,
}) => {
  await open(page);
  const { id, text } = await oldNote(page);
  await content(page).click();
  await type(page, "abc ");
  const fire = (t: string) =>
    page.evaluate(
      (name) =>
        document
          .querySelector(".editor-host .cm-content")!
          .dispatchEvent(new CompositionEvent(name, { bubbles: true, data: "" })),
      t,
    );
  await fire("compositionstart");
  await page.keyboard.insertText("한");
  // The page goes away before compositionend: the session ends now, with the text as it stands.
  await page.evaluate(() => window.dispatchEvent(new Event("pagehide")));
  await expect.poll(async () => updatedOf(await stored(page, id))).not.toBe(OLD);
  expectStamped(text, await stored(page, id), "abc 한");
  await fire("compositionend");
});

test("a note switch sets updated and the list sorted by update time follows", async ({ page }) => {
  await open(page);
  const a = await oldNote(page);
  await content(page).click();
  await type(page, "first note");
  await savedBody(page, a.id, "first note");
  const b = await oldNote(page); // opening another note ends the session of the first
  await expect.poll(async () => updatedOf(await stored(page, a.id))).not.toBe(OLD);
  expectStamped(a.text, await stored(page, a.id), "first note");
  await content(page).click();
  await type(page, "second note");
  await savedBody(page, b.id, "second note");
  await page.getByTestId("note-row").filter({ hasText: "first note" }).click();
  await expect.poll(async () => updatedOf(await stored(page, b.id))).not.toBe(OLD);
  // Keys sent while the note is still loading are dropped (the editor is read-only then): wait for its text.
  await expect.poll(() => editorValue(page)).toBe("first note");
  await content(page).click();
  await page.keyboard.press("ControlOrMeta+End");
  await type(page, " again");
  await blur(page);
  await expect(page.getByTestId("note-row").first()).toContainText("first note again");
});

test("a pause in typing sets updated without a blur", async ({ page }) => {
  test.slow(); // waits for the idle time
  await open(page);
  const { id, text } = await oldNote(page);
  await content(page).click();
  await type(page, "idle");
  await savedBody(page, id, "idle");
  expect(updatedOf(await stored(page, id))).toBe(OLD);
  await expect
    .poll(async () => updatedOf(await stored(page, id)), { timeout: 25_000 })
    .not.toBe(OLD);
  expectStamped(text, await stored(page, id), "idle");
  await expect(content(page)).toBeFocused();
});
