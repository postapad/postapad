// First-release acceptance scenarios (create, edit, reload, export, labels) as whole user journeys,
// Chromium + WebKit.
// Finer-grained cases live in the other specs; this file keeps the end-to-end flows together.
import type { Page } from "@playwright/test";
import { readFile } from "node:fs/promises";
import { readZip } from "@postapad/core";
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
}
interface Ed {
  getValue(): string;
}
const ids = (page: Page) =>
  page.evaluate(() => (globalThis as unknown as { __postapadTest: Store }).__postapadTest.ids());
const stored = (page: Page, id: string) =>
  page.evaluate(
    (i) => (globalThis as unknown as { __postapadTest: Store }).__postapadTest.text(i),
    id,
  );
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
/** Creates a note, focuses the editor and types `text`; resolves to its id once saved. */
async function writeNote(page: Page, text: string): Promise<string> {
  const before = await ids(page);
  await page.getByTestId("new-note").click();
  await expect(content(page)).toHaveAttribute("contenteditable", "true");
  await expect.poll(async () => (await ids(page)).length).toBe(before.length + 1);
  const id = (await ids(page)).find((i) => !before.includes(i))!;
  // The editor is bound to the new (empty) note: before that, typed text would go into the previous one.
  await expect.poll(() => editorValue(page)).toBe("");
  await content(page).click();
  await type(page, text);
  await expect.poll(async () => body(await stored(page, id))).toBe(text);
  return id;
}
/**
 * Ends the edit session (blur), which may set the frontmatter `updated` value, and waits until that write is
 * stored, so the stored text read next is final.
 */
async function settle(page: Page, id: string): Promise<void> {
  await page.evaluate(() => (document.activeElement as HTMLElement | null)?.blur());
  await page.waitForTimeout(200);
  await expect.poll(() => pendingOf(page, id)).toBeNull();
  // The write that sets `updated` may still be running (slow WebKit): wait until the stored text holds still.
  let last = "";
  await expect
    .poll(
      async () => {
        const now = await stored(page, id);
        const same = now === last;
        last = now;
        return same;
      },
      { intervals: [300] },
    )
    .toBe(true);
}
async function fileMenu(page: Page, item: RegExp) {
  await page.getByRole("menuitem", { name: "File" }).click();
  await page.getByRole("menuitem", { name: item }).click();
}

test("create, edit, reload: the content persists byte-exact", async ({ page }) => {
  await open(page);
  const id = await writeNote(page, "첫 메모 first memo");
  await settle(page, id);
  const full = await stored(page, id);
  await page.reload();
  await page.waitForFunction(() => "__postapadTest" in globalThis && "__postapadEditor" in window);
  await expect(page.getByTestId("note-title")).toHaveText(["첫 메모 first memo"]);
  await page.getByTestId("note-row").first().click();
  await expect.poll(() => editorValue(page)).toBe("첫 메모 first memo");
  expect(await stored(page, id)).toBe(full);
});

test("export all as a zip, import the notes into a fresh profile: byte-equal", async ({
  page,
  browser,
}) => {
  await open(page);
  const a = await writeNote(page, "장보기 우유 계란");
  const b = await writeNote(page, "plan\nsecond line");
  await settle(page, b); // the menu takes the focus: the edit session ends before the export
  const original = new Map([
    [a, await stored(page, a)],
    [b, await stored(page, b)],
  ]);
  const [dl] = await Promise.all([page.waitForEvent("download"), fileMenu(page, /Export all/)]);
  const entries = readZip(new Uint8Array(await readFile((await dl.path())!)));
  const notes = entries.filter((e) => e.name.endsWith(".md"));
  expect(notes).toHaveLength(2);

  const fresh = await browser.newContext(); // a new profile: empty IndexedDB
  try {
    const page2 = await fresh.newPage();
    const problems: string[] = [];
    page2.on("console", (m) => m.type() === "error" && problems.push(m.text()));
    page2.on("pageerror", (e) => problems.push(String(e)));
    await open(page2);
    expect(await ids(page2)).toHaveLength(0);
    await page2.getByTestId("import-input").setInputFiles(
      notes.map((n) => ({
        name: n.name,
        mimeType: "text/markdown",
        buffer: Buffer.from(n.data),
      })),
    );
    await expect(page2.getByTestId("note-row")).toHaveCount(2);
    const importedIds = await ids(page2);
    expect([...importedIds].sort()).toEqual([...original.keys()].sort());
    for (const id of importedIds) expect(await stored(page2, id)).toBe(original.get(id));
    expect(problems).toEqual([]);
  } finally {
    await fresh.close();
  }
});

test("real Korean IME composition (Chromium) is stored without loss or duplication", async ({
  page,
  browserName,
}) => {
  test.skip(
    browserName !== "chromium",
    "Input.imeSetComposition exists only in the Chromium DevTools protocol; WebKit has no IME driver",
  );
  await open(page);
  await page.getByTestId("new-note").click();
  await expect(content(page)).toHaveAttribute("contenteditable", "true");
  const cdp = await page.context().newCDPSession(page);
  await content(page).click();
  for (const step of ["ㅎ", "하", "한", "한ㄱ", "한그", "한글"])
    await cdp.send("Input.imeSetComposition", {
      text: step,
      selectionStart: step.length,
      selectionEnd: step.length,
    });
  await cdp.send("Input.insertText", { text: "한글" });
  await type(page, " ok");
  await expect.poll(() => editorValue(page)).toBe("한글 ok");
  const [id] = await ids(page);
  await expect.poll(async () => body(await stored(page, id!))).toBe("한글 ok");
});

test("label shortcuts insert definitions and survive a reload", async ({ page }) => {
  await open(page);
  await page.getByTestId("new-note").click();
  await expect(content(page)).toHaveAttribute("contenteditable", "true");
  await content(page).click();
  await type(page, "할 일 ");
  await page.keyboard.press("Control+Shift+Digit1");
  await page.keyboard.press("Control+Shift+Digit2");
  await expect.poll(() => editorValue(page)).toBe("할 일 [중요][긴급]");
  const [id] = await ids(page);
  await expect.poll(async () => body(await stored(page, id!))).toBe("할 일 [중요][긴급]");
  await page.reload();
  await page.waitForFunction(() => "__postapadTest" in globalThis && "__postapadEditor" in window);
  await page.getByTestId("note-row").first().click();
  await expect.poll(() => editorValue(page)).toBe("할 일 [중요][긴급]");
});

test("trash a note, then restore it with its text intact", async ({ page }) => {
  await open(page);
  const id = await writeNote(page, "keep this");
  const full = await stored(page, id);
  await page.getByRole("button", { name: "Move note to trash" }).click();
  await expect(page.getByTestId("sidebar-empty")).toBeVisible();
  await page.getByTestId("view-trash").click();
  await expect(page.getByTestId("note-title")).toHaveText(["keep this"]);
  await page.getByRole("button", { name: "Restore note from trash" }).click();
  await page.getByTestId("view-notes").click();
  await expect(page.getByTestId("note-title")).toHaveText(["keep this"]);
  await page.getByTestId("note-row").first().click();
  await expect.poll(() => editorValue(page)).toBe("keep this");
  expect(body(await stored(page, id))).toBe(body(full));
});

test("a second tab cannot write the note the first tab holds, but can write others", async ({
  page,
  context,
}) => {
  await open(page);
  const id = await writeNote(page, "mine");
  const second = await context.newPage();
  await open(second);
  await expect(second.getByTestId("banner-other-tab")).toHaveCount(0);
  await second.getByTestId("note-row").first().click();
  await expect(second.getByTestId("banner-other-window")).toBeVisible();
  await expect(content(second)).toHaveAttribute("contenteditable", "false");
  await expect(second.getByTestId("new-note")).not.toHaveAttribute("aria-disabled", "true");
  await second.waitForTimeout(300);
  expect(await ids(second)).toEqual([id]);
  expect(body(await stored(second, id))).toBe("mine");
});
