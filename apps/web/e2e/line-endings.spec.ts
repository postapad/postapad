// Line endings in the editor for notes whose frontmatter and body use different ones: an LF frontmatter (as the app
// writes it) over a CRLF body, and the reverse. New lines take the ending of the region they are typed in, no lone
// CR ever appears, untouched lines keep their bytes, and undo / redo come back to the exact bytes.
import type { Page } from "@playwright/test";
import { expect, test } from "./fixtures";

interface Store {
  ids(): string[];
  text(id: string): Promise<string>;
  setBody(id: string, body: string): Promise<void>;
  setText(id: string, text: string): Promise<void>;
}
interface Ed {
  getValue(): string;
  setSelection(from: number, to?: number): void;
}
const store = (page: Page) =>
  ({
    ids: () =>
      page.evaluate(() =>
        (globalThis as unknown as { __postapadTest: Store }).__postapadTest.ids(),
      ),
    text: (id: string) =>
      page.evaluate(
        (i) => (globalThis as unknown as { __postapadTest: Store }).__postapadTest.text(i),
        id,
      ),
    setBody: (id: string, body: string) =>
      page.evaluate(
        ([i, b]) =>
          (globalThis as unknown as { __postapadTest: Store }).__postapadTest.setBody(i!, b!),
        [id, body],
      ),
    setText: (id: string, text: string) =>
      page.evaluate(
        ([i, t]) =>
          (globalThis as unknown as { __postapadTest: Store }).__postapadTest.setText(i!, t!),
        [id, text],
      ),
  }) as const;
/** The body in the editor, exact bytes (the hook returns the body without the frontmatter). */
const editorValue = (page: Page) =>
  page.evaluate(() => (window as unknown as { __postapadEditor: Ed }).__postapadEditor.getValue());
/** Select in body positions (a line break counts as one). */
const select = (page: Page, from: number, to = from) =>
  page.evaluate(
    ([f, t]) =>
      (window as unknown as { __postapadEditor: Ed }).__postapadEditor.setSelection(f!, t),
    [from, to],
  );
const content = (page: Page) => page.locator(".editor-host .cm-content");
const type = (page: Page, text: string) => page.keyboard.type(text, { delay: 30 });
/** A paste event with plain text, as the browser sends it for Ctrl+V. */
const paste = (page: Page, text: string) =>
  page.evaluate((t) => {
    const data = new DataTransfer();
    data.setData("text/plain", t);
    const ev = new ClipboardEvent("paste", {
      clipboardData: data,
      bubbles: true,
      cancelable: true,
    });
    document.querySelector(".editor-host .cm-content")!.dispatchEvent(ev);
  }, text);

const view = (s: string) => s.replace(/\r\n?/g, "\n");
/** Body position right after `needle` in `body`. */
const end = (body: string, needle: string) => {
  const i = view(body).indexOf(needle);
  if (i < 0) throw new Error(`missing ${needle}`);
  return i + needle.length;
};
const start = (body: string, needle: string) => end(body, needle) - needle.length;
const prefixOf = (full: string) => full.slice(0, full.length - bodyOf(full).length);
const bodyOf = (full: string) => full.replace(/^---\r?\n[\s\S]*?\r?\n---\r?\n/, "");
const loneCr = (s: string) => /\r(?!\n)/.test(s);
const bareLf = (s: string) => /(^|[^\r])\n/.test(s);

async function open(page: Page): Promise<void> {
  await page.addInitScript(() => {
    (window as unknown as { __postapadE2E: boolean }).__postapadE2E = true;
  });
  await page.goto("/");
  await page.waitForFunction(() => "__postapadTest" in globalThis && "__postapadEditor" in window);
}
async function newNote(page: Page): Promise<string> {
  const before = (await store(page).ids()).length;
  await page.getByTestId("new-note").click();
  await expect(content(page)).toHaveAttribute("contenteditable", "true");
  await expect.poll(async () => (await store(page).ids()).length).toBe(before + 1);
  return (await store(page).ids()).find((i) => i)!;
}

/** Undo until nothing changes; every state on the way passes `check`. Returns the last value. */
async function undoAll(page: Page, check: (v: string) => void): Promise<string> {
  let v = await editorValue(page);
  for (let i = 0; i < 40; i++) {
    await page.keyboard.press("ControlOrMeta+z");
    const next = await editorValue(page);
    check(next);
    if (next === v) return next;
    v = next;
  }
  return v;
}
async function redoAll(page: Page, check: (v: string) => void): Promise<string> {
  let v = await editorValue(page);
  for (let i = 0; i < 40; i++) {
    await page.keyboard.press("ControlOrMeta+Shift+KeyZ");
    const next = await editorValue(page);
    check(next);
    if (next === v) return next;
    v = next;
  }
  return v;
}

// Each scenario walks every undo and redo step (dozens of round trips): give it the slow-test budget.
test.beforeEach(() => test.slow());

const CRLF_BODY = "# 장보기\r\n- [ ] 우유\r\n- [ ] 계란\r\n메모 끝\r\n";
const CRLF_EDITED =
  "# 장보기\r\n붙여넣기\r\n둘째\r\n- [ ] **우유**\r\n- [ ] 계란\r\n- [ ] 빵\r\n> 메모 끝!\r\n> 새 줄\r\n";

test("LF frontmatter + CRLF body: typing, Enter, lists, paste and formats use CRLF; undo/redo exact", async ({
  page,
}) => {
  await open(page);
  const id = await newNote(page);
  await store(page).setBody(id, CRLF_BODY);
  await expect.poll(() => editorValue(page)).toBe(CRLF_BODY);
  const prefix = prefixOf(await store(page).text(id));
  expect(prefix.startsWith("---\n")).toBe(true);
  expect(prefix).not.toContain("\r");
  await content(page).click();

  // Typing at the end of a CRLF line, then Enter: no lone CR, the new line ends with CRLF.
  await select(page, end(CRLF_BODY, "메모 끝"));
  await type(page, "!");
  await page.keyboard.press("Enter");
  await type(page, "새 줄");
  let v = await editorValue(page);
  expect(v).toBe("# 장보기\r\n- [ ] 우유\r\n- [ ] 계란\r\n메모 끝!\r\n새 줄\r\n");
  // Enter in a task list continues it with CRLF.
  await select(page, end(v, "계란"));
  await page.keyboard.press("Enter");
  await type(page, "빵");
  // A paste with LF line endings gets the CRLF of its region.
  v = await editorValue(page);
  await select(page, end(v, "# 장보기"));
  await paste(page, "\n붙여넣기\n둘째");
  // Format commands: bold (shortcut) and quote over two lines (toolbar).
  v = await editorValue(page);
  await select(page, start(v, "우유"), end(v, "우유"));
  await page.keyboard.press("ControlOrMeta+b");
  v = await editorValue(page);
  await select(page, start(v, "메모 끝!"), end(v, "새 줄"));
  await page.getByTestId("fmt-quote").click();

  await expect.poll(() => editorValue(page)).toBe(CRLF_EDITED);
  await expect.poll(async () => store(page).text(id)).toBe(prefix + CRLF_EDITED);

  const allCrlf = (s: string) => {
    expect(loneCr(s), JSON.stringify(s)).toBe(false);
    expect(bareLf(s), JSON.stringify(s)).toBe(false);
  };
  expect(await undoAll(page, allCrlf)).toBe(CRLF_BODY);
  await expect.poll(async () => store(page).text(id)).toBe(prefix + CRLF_BODY);
  expect(await redoAll(page, allCrlf)).toBe(CRLF_EDITED);
  await expect.poll(async () => store(page).text(id)).toBe(prefix + CRLF_EDITED);

  await page.reload();
  await page.waitForFunction(() => "__postapadTest" in globalThis && "__postapadEditor" in window);
  await page.getByTestId("note-row").first().click();
  await expect.poll(() => editorValue(page)).toBe(CRLF_EDITED);
  expect(await store(page).text(id)).toBe(prefix + CRLF_EDITED);
});

const LF_BODY = "할 일\n- a\n끝\n";
const LF_EDITED = "할 일\np\nq\n- a\n- b\n**끝**!\nx\n";

test("CRLF frontmatter + LF body: new lines use LF; the frontmatter keeps CRLF; undo/redo exact", async ({
  page,
}) => {
  await open(page);
  const id = await newNote(page);
  await store(page).setBody(id, LF_BODY);
  await expect.poll(() => editorValue(page)).toBe(LF_BODY);
  // The same note with a CRLF frontmatter, as another writer would save it (the body is unchanged, so the
  // editor adopts the new frontmatter in place).
  const prefix = prefixOf(await store(page).text(id)).replace(/\n/g, "\r\n");
  await store(page).setText(id, prefix + LF_BODY);
  await expect.poll(async () => store(page).text(id)).toBe(prefix + LF_BODY);
  await content(page).click();

  await select(page, end(LF_BODY, "- a"));
  await page.keyboard.press("Enter"); // list continuation
  await type(page, "b");
  let v = await editorValue(page);
  await select(page, end(v, "끝"));
  await type(page, "!");
  await page.keyboard.press("Enter");
  await type(page, "x");
  v = await editorValue(page);
  await select(page, end(v, "할 일"));
  await paste(page, "\r\np\r\nq"); // CRLF on the clipboard becomes LF here
  v = await editorValue(page);
  await select(page, start(v, "끝"), end(v, "끝"));
  await page.keyboard.press("ControlOrMeta+b");

  await expect.poll(() => editorValue(page)).toBe(LF_EDITED);
  await expect.poll(async () => store(page).text(id)).toBe(prefix + LF_EDITED);

  const allLf = (s: string) => expect(s, JSON.stringify(s)).not.toContain("\r");
  expect(await undoAll(page, allLf)).toBe(LF_BODY);
  expect(await redoAll(page, allLf)).toBe(LF_EDITED);
  await expect.poll(async () => store(page).text(id)).toBe(prefix + LF_EDITED);
});
