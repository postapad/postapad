// The editor bound to stored notes: autosave, reload, recovery, conflicts, second tab, composition.
import type { Page } from "@playwright/test";
import { expect, test } from "./fixtures";

/** The pending mirror entry of note `id` (a page's own entry is keyed by its writer id), or null. */
const pendingOf = (page: Page, id: string): Promise<string | null> =>
  page.evaluate((i) => {
    for (let n = 0; n < localStorage.length; n++) {
      const k = localStorage.key(n)!;
      if (
        k === `postapad:pending:${i}` ||
        (k.startsWith("postapad:pending:") && k.endsWith(`:${i}`))
      )
        return localStorage.getItem(k);
    }
    return null;
  }, id);

interface Store {
  ids(): string[];
  text(id: string): Promise<string>;
  setBody(id: string, body: string): Promise<void>;
  pin(id: string, pinned: boolean): Promise<void>;
  rev(id: string): Promise<string>;
  rawPin(id: string, pinned: boolean): Promise<void>;
  holdWrites(on: boolean): void;
}
interface Ed {
  getValue(): string;
}
const stored = (page: Page, id: string) =>
  page.evaluate(
    (i) => (globalThis as unknown as { __postapadTest: Store }).__postapadTest.text(i),
    id,
  );
const setBody = (page: Page, id: string, body: string) =>
  page.evaluate(
    ([i, b]) => (globalThis as unknown as { __postapadTest: Store }).__postapadTest.setBody(i!, b!),
    [id, body],
  );
const storedRev = (page: Page, id: string) =>
  page.evaluate(
    (i) => (globalThis as unknown as { __postapadTest: Store }).__postapadTest.rev(i),
    id,
  );
const holdWrites = (page: Page, on: boolean) =>
  page.evaluate(
    (o) => (globalThis as unknown as { __postapadTest: Store }).__postapadTest.holdWrites(o),
    on,
  );
const rawPin = (page: Page, id: string) =>
  page.evaluate(
    (i) => (globalThis as unknown as { __postapadTest: Store }).__postapadTest.rawPin(i, true),
    id,
  );
const ids = (page: Page) =>
  page.evaluate(() => (globalThis as unknown as { __postapadTest: Store }).__postapadTest.ids());
const editorValue = (page: Page) =>
  page.evaluate(() => (window as unknown as { __postapadEditor: Ed }).__postapadEditor.getValue());
const content = (page: Page) => page.locator(".editor-host .cm-content");
const type = (page: Page, text: string) => page.keyboard.type(text, { delay: 30 });
const body = (full: string) => full.replace(/^---\r?\n[\s\S]*?\r?\n---\r?\n/, "");

async function open(page: Page): Promise<void> {
  await page.addInitScript(() => {
    (window as unknown as { __postapadE2E: boolean }).__postapadE2E = true;
  });
  await page.goto("/");
  await page.waitForFunction(() => "__postapadTest" in globalThis && "__postapadEditor" in window);
}
async function newNote(page: Page): Promise<string> {
  const before = (await ids(page)).length;
  await page.getByTestId("new-note").click();
  await expect(content(page)).toHaveAttribute("contenteditable", "true");
  await expect.poll(async () => (await ids(page)).length).toBe(before + 1);
  return (await ids(page)).find((i) => i)!;
}
const waitSaved = (page: Page, id: string, text: string) =>
  expect.poll(async () => body(await stored(page, id))).toBe(text);
/**
 * Ends the edit session (blur), which may set the frontmatter `updated` value, and waits until that write is
 * stored, so the stored text read next is final (a reload then writes nothing).
 */
async function settle(page: Page, id: string): Promise<void> {
  await page.evaluate(() => (document.activeElement as HTMLElement | null)?.blur());
  await page.waitForTimeout(200);
  await expect.poll(() => pendingOf(page, id)).toBeNull();
}

test("typed text (Korean included) survives a reload byte-exact", async ({ page }) => {
  await open(page);
  const id = await newNote(page);
  await content(page).click();
  await type(page, "안녕하세요 Hello");
  await waitSaved(page, id, "안녕하세요 Hello");
  await settle(page, id);
  const full = await stored(page, id);
  expect(full.startsWith("---\n")).toBe(true);
  expect(await editorValue(page)).toBe("안녕하세요 Hello"); // (the hook shows the body)
  await page.reload();
  await page.waitForFunction(() => "__postapadTest" in globalThis && "__postapadEditor" in window);
  await page.getByTestId("note-row").first().click();
  await expect.poll(() => editorValue(page)).toBe("안녕하세요 Hello");
  expect(await stored(page, id)).toBe(full);
});

test("a reload right after typing keeps the text, with no copy and no missing notice", async ({
  page,
}) => {
  await open(page);
  const id = await newNote(page);
  await content(page).click();
  await type(page, "typed right before the reload");
  await expect.poll(() => editorValue(page)).toBe("typed right before the reload");
  await page.reload(); // inside the save delay: the text may only be in the pending copy
  await page.waitForFunction(() => "__postapadTest" in globalThis && "__postapadEditor" in window);
  await expect.poll(async () => body(await stored(page, id))).toBe("typed right before the reload");
  expect(await ids(page)).toHaveLength(1);
  await page.getByTestId("note-row").first().click();
  await expect.poll(() => editorValue(page)).toBe("typed right before the reload");
  await expect(page.getByTestId("banner-missing")).toHaveCount(0);
  await expect(content(page)).toHaveAttribute("contenteditable", "true");
});

test("the frontmatter is locked: typing, Backspace and Delete cannot reach it", async ({
  page,
}) => {
  // The raw YAML is shown here (View option) so the protection of the visible block is exercised.
  await page.addInitScript(() =>
    localStorage.setItem("postapad:settings", '{"showFrontmatter":true}'),
  );
  await open(page);
  const id = await newNote(page);
  await content(page).click();
  await type(page, "abc");
  await waitSaved(page, id, "abc");
  const full = await stored(page, id);
  await page.keyboard.press("ControlOrMeta+Home");
  await type(page, "zzz"); // the caret is at the very start: inside the protected block
  await page.keyboard.press("Backspace");
  await page.keyboard.press("Delete");
  await page.keyboard.press("ControlOrMeta+a");
  await page.keyboard.press("Backspace");
  await page.waitForTimeout(800);
  await waitSaved(page, id, ""); // select all + Delete empties the body only
  const now = await stored(page, id);
  expect(now.slice(0, now.length - body(now).length)).toBe(full.slice(0, full.length - 3));
  expect(now.startsWith("---\n")).toBe(true);
  expect(await editorValue(page)).toBe(body(now));
  // Select all + type replaces the body; the frontmatter stays.
  await type(page, "x");
  await page.keyboard.press("ControlOrMeta+a");
  await type(page, "new 본문");
  await waitSaved(page, id, "new 본문");
  expect((await stored(page, id)).startsWith(full.slice(0, full.length - 3))).toBe(true);
});

// Existing CRLF lines stay as they are; new lines take the ending of the region they are typed in (CRLF here,
// although the frontmatter uses LF).
test("CRLF text is kept byte-exact when edited", async ({ page }) => {
  await open(page);
  const id = await newNote(page);
  await setBody(page, id, "a\r\n한글\r\n"); // stored text with Windows line endings
  await expect.poll(() => editorValue(page)).toBe("a\r\n한글\r\n");
  await content(page).click();
  await page.keyboard.press("ControlOrMeta+End");
  await type(page, "z");
  await page.keyboard.press("Enter");
  await type(page, "y");
  await waitSaved(page, id, "a\r\n한글\r\nz\r\ny");
  await page.reload();
  await page.waitForFunction(() => "__postapadTest" in globalThis && "__postapadEditor" in window);
  await page.getByTestId("note-row").first().click();
  await expect.poll(() => editorValue(page)).toBe("a\r\n한글\r\nz\r\ny");
});

test("pagehide flushes before the debounce", async ({ page }) => {
  await open(page);
  const id = await newNote(page);
  await content(page).click();
  await type(page, "quick");
  await page.evaluate(() => window.dispatchEvent(new Event("pagehide")));
  // Wait on the stored text itself, with the default poll timeout (no tight deadline: it flaked under load).
  await expect.poll(async () => body(await stored(page, id))).toBe("quick");
});

test("a metadata change while editing is merged without a dialog", async ({ page }) => {
  await open(page);
  const id = await newNote(page);
  await content(page).click();
  await type(page, "abc");
  await page.evaluate(
    (i) => (globalThis as unknown as { __postapadTest: Store }).__postapadTest.pin(i, true),
    id,
  );
  await type(page, "def");
  await waitSaved(page, id, "abcdef");
  expect(await stored(page, id)).toContain("pinned: true");
  await expect(page.getByTestId("banner-conflict")).toHaveCount(0);
});

for (const [name, at, expected] of [
  ["text typed just before a crash is restored in place", "now", "recovered text"],
  ["text based on an older stored version is saved as a new note", "old", "stale text"],
] as const) {
  test(name, async ({ page }) => {
    await open(page);
    const id = await newNote(page);
    await content(page).click();
    await type(page, "base");
    await waitSaved(page, id, "base");
    // The page clears its own mirror only after the write returns, which can be after the text is readable:
    // wait for that, or it would remove the entry written below.
    await expect.poll(() => pendingOf(page, id)).toBeNull();
    await settle(page, id); // the reload must not end the edit session after the entry below is written
    const full = await stored(page, id);
    const text = full.slice(0, full.length - "base".length) + expected;
    // "old": the mirror names a base rev the stored note no longer has (its timestamp claims to be newer).
    const base = at === "old" ? "not-the-stored-rev" : await storedRev(page, id);
    await page.evaluate(
      ([i, t, b]) =>
        localStorage.setItem(
          `postapad:pending:${i}`,
          JSON.stringify({ text: t, at: Date.now() + 1000, base: b }),
        ),
      [id, text, base],
    );
    await page.reload();
    await page.waitForFunction(() => "__postapadTest" in globalThis);
    // Startup recovery runs after the reload; under full-suite load WebKit needs well over the default 5 s.
    const recovery = { timeout: 20_000 };
    if (at === "now") {
      await expect.poll(async () => body(await stored(page, id)), recovery).toBe(expected);
      expect(await ids(page)).toHaveLength(1);
    } else {
      await expect.poll(async () => (await ids(page)).length, recovery).toBe(2);
      expect(body(await stored(page, id))).toBe("base");
      const copy = (await ids(page)).find((i) => i !== id)!;
      expect(body(await stored(page, copy))).toBe(expected);
    }
    await expect(page.getByTestId("banner-recovery")).toBeVisible(recovery);
    expect(await page.evaluate(() => localStorage.length)).toBeLessThan(99);
    expect(await pendingOf(page, id)).toBeNull();
  });
}

async function conflictSetup(page: Page, context: import("@playwright/test").BrowserContext) {
  await open(page);
  const id = await newNote(page);
  await content(page).click();
  await type(page, "base");
  await waitSaved(page, id, "base");
  const other = await context.newPage();
  await open(other);
  // The edited tab's save is held until the other tab has written, so the order does not depend on how fast the
  // other tab is (a slow machine would otherwise let the 500 ms debounce save first).
  await holdWrites(page, true);
  await type(page, "X"); // pending...
  await setBody(other, id, "their body"); // ...and the other tab writes first
  await holdWrites(page, false); // now the pending save runs against the changed note
  await expect(page.getByTestId("banner-conflict")).toBeVisible();
  expect(body(await stored(page, id))).toBe("their body"); // nothing was overwritten
  expect(await editorValue(page)).toBe("baseX"); // nothing was dropped
  await expect(content(page)).toHaveAttribute("contenteditable", "false");
  return { id, other };
}

test("conflict: keep my version saves the other one as a new note", async ({ page, context }) => {
  const { id } = await conflictSetup(page, context);
  await page.getByTestId("conflict-keep-mine").click();
  await expect.poll(async () => body(await stored(page, id))).toBe("baseX");
  await expect.poll(async () => (await ids(page)).length).toBe(2);
  const copy = (await ids(page)).find((i) => i !== id)!;
  expect(body(await stored(page, copy))).toBe("their body");
  await expect(page.getByTestId("banner-conflict")).toHaveCount(0);
});

test("conflict: load the other version saves mine as a new note", async ({ page, context }) => {
  const { id } = await conflictSetup(page, context);
  await page.getByTestId("conflict-load-theirs").click();
  await expect.poll(() => editorValue(page)).toBe("their body");
  await expect.poll(async () => (await ids(page)).length).toBe(2);
  const copy = (await ids(page)).find((i) => i !== id)!;
  expect(body(await stored(page, copy))).toBe("baseX");
  expect(body(await stored(page, id))).toBe("their body");
  await expect(page.getByTestId("banner-conflict")).toHaveCount(0);
});

test("a metadata change written elsewhere is never reverted by later typing", async ({
  page,
  context,
}) => {
  await open(page);
  const id = await newNote(page);
  await content(page).click();
  await type(page, "abc");
  await waitSaved(page, id, "abc");
  const other = await context.newPage();
  await open(other);
  await type(page, "d"); // pending...
  await rawPin(other, id); // ...while another writer changes only the metadata
  await waitSaved(page, id, "abcd"); // merged on top of it
  expect(await stored(page, id)).toContain("pinned: true");
  await type(page, "ef"); // the editor's old frontmatter must not be written back
  await waitSaved(page, id, "abcdef");
  expect(await stored(page, id)).toContain("pinned: true");
  await page.keyboard.press("ControlOrMeta+z"); // body undo history survived the metadata update
  await expect.poll(() => editorValue(page)).not.toBe("abcdef");
  await expect.poll(async () => stored(page, id)).toContain("pinned: true");
});

test("a second tab is read-only only for the note the first tab holds, until the first one closes", async ({
  page,
  context,
}) => {
  await open(page);
  const id = await newNote(page);
  await content(page).click();
  await type(page, "mine");
  await waitSaved(page, id, "mine");
  const second = await context.newPage();
  await open(second);
  await expect(second.getByTestId("banner-other-tab")).toHaveCount(0);
  await second.getByTestId("note-row").first().click();
  await expect(second.getByTestId("banner-other-window")).toBeVisible();
  await expect(content(second)).toHaveAttribute("contenteditable", "false");
  await expect.poll(() => editorValue(second)).toBe("mine");
  // The vault itself is not read-only there: other notes can still be made.
  await expect(second.getByTestId("new-note")).not.toHaveAttribute("aria-disabled", "true");
  await second.getByTestId("new-note").click();
  await expect.poll(async () => (await ids(second)).length).toBe(2);
  // Typed into, so it is not removed as an untouched new note when the tab moves on.
  await expect(content(second)).toHaveAttribute("contenteditable", "true");
  await content(second).click();
  await type(second, "other");
  const other = (await ids(second)).find((n) => n !== id)!;
  await waitSaved(second, other, "other");
  await second.getByTestId("note-row").filter({ hasText: "mine" }).first().click();
  await expect(content(second)).toHaveAttribute("contenteditable", "false");
  // The first tab's last words reach storage; the second re-reads before it allows editing.
  await type(page, " more");
  await page.close();
  await expect(second.getByTestId("banner-other-window")).toHaveCount(0);
  await expect(content(second)).toHaveAttribute("contenteditable", "true");
  await expect.poll(() => editorValue(second)).toBe("mine more");
  await content(second).click();
  await second.keyboard.press("ControlOrMeta+End");
  await type(second, "!");
  await waitSaved(second, id, "mine more!");
  await expect(second.getByTestId("banner-conflict")).toHaveCount(0);
  expect(await ids(second)).toHaveLength(2);
});

test("autosave waits for an IME composition to end", async ({ page }) => {
  await open(page);
  const id = await newNote(page);
  await content(page).click();
  const fire = (type: string) =>
    page.evaluate(
      (t) =>
        document
          .querySelector(".editor-host .cm-content")!
          .dispatchEvent(new CompositionEvent(t, { bubbles: true, data: "" })),
      type,
    );
  await fire("compositionstart");
  await page.keyboard.insertText("한");
  await page.waitForTimeout(1300); // well past the debounce: the save waits, it never forces a commit
  expect(body(await stored(page, id))).toBe(""); // not saved mid-composition
  await fire("compositionend");
  await waitSaved(page, id, "한");
});

test("a note purged while open stops saving, keeps its text and offers a new note", async ({
  page,
  context,
}) => {
  await open(page);
  const id = await newNote(page);
  await content(page).click();
  await type(page, "base");
  await waitSaved(page, id, "base");
  const other = await context.newPage();
  await open(other);
  await type(page, "X"); // pending...
  await other.evaluate(
    (i) =>
      (
        globalThis as unknown as { __postapadTest: { rawPurge(i: string): Promise<void> } }
      ).__postapadTest.rawPurge(i),
    id,
  ); // ...while another tab purges the note
  await expect(page.getByTestId("banner-missing")).toBeVisible();
  expect(await editorValue(page)).toBe("baseX"); // nothing was dropped
  await expect(content(page)).toHaveAttribute("contenteditable", "false");
  // The old behaviour retried every 5 s and showed "could not be saved": wait past one retry period.
  await page.waitForTimeout(6000);
  await expect(page.getByTestId("banner-save-failed")).toHaveCount(0);
  expect(await pendingOf(page, id)).toContain("baseX");
  await page.getByTestId("missing-save-as-note").dblclick(); // a double click makes one note
  await expect(page.getByTestId("banner-missing-saved")).toBeVisible();
  await expect.poll(async () => (await ids(page)).length).toBe(1);
  await page.waitForTimeout(300);
  expect(await ids(page)).toHaveLength(1);
  const copy = (await ids(page))[0]!;
  expect(copy).not.toBe(id);
  expect(body(await stored(page, copy))).toBe("baseX");
  expect(await pendingOf(page, id)).toBeNull();
});

test("text of a note purged while open, not saved before the page closed, becomes a new note at the next start", async ({
  page,
  context,
}) => {
  await open(page);
  const id = await newNote(page);
  await content(page).click();
  await type(page, "base");
  await waitSaved(page, id, "base");
  const other = await context.newPage();
  await open(other);
  await type(page, "Y");
  await other.evaluate(
    (i) =>
      (
        globalThis as unknown as { __postapadTest: { rawPurge(i: string): Promise<void> } }
      ).__postapadTest.rawPurge(i),
    id,
  );
  await expect(page.getByTestId("banner-missing")).toBeVisible();
  await other.close();
  await page.reload(); // without "Save as a new note"
  await page.waitForFunction(() => "__postapadTest" in globalThis);
  await expect(page.getByTestId("banner-recovery")).toBeVisible();
  await expect.poll(async () => (await ids(page)).length).toBe(1);
  const copy = (await ids(page))[0]!;
  expect(copy).not.toBe(id); // the purged id is not brought back
  expect(body(await stored(page, copy))).toBe("baseY");
  expect(await pendingOf(page, id)).toBeNull();
});
