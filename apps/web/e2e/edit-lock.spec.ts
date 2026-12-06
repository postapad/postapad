// Editing rights per note: a second tab or window is read-only only for the note another window edits; "Take over
// editing" moves the note, a silent holder is overruled, and a save in flight is waited for, never forced.
import type { Page } from "@playwright/test";
import { expect, test } from "./fixtures";

interface Ed {
  getValue(): string;
}
const call = (page: Page, name: string, arg?: unknown): Promise<unknown> =>
  page.evaluate(
    ([n, a]) =>
      (globalThis as unknown as { __postapadTest: Record<string, (x?: unknown) => unknown> })
        .__postapadTest[n as string]!(a),
    [name, arg],
  );
const ids = async (page: Page) => (await call(page, "ids")) as string[];
const text = async (page: Page, id: string) => (await call(page, "text", id)) as string;
const content = (page: Page) => page.locator(".editor-host .cm-content");
const editorValue = (page: Page) =>
  page.evaluate(() => (window as unknown as { __postapadEditor: Ed }).__postapadEditor.getValue());
const body = (full: string) => full.replace(/^---\r?\n[\s\S]*?\r?\n---\r?\n/, "");

async function open(page: Page): Promise<void> {
  await page.addInitScript(() => {
    (window as unknown as { __postapadE2E: boolean }).__postapadE2E = true;
  });
  await page.goto("/");
  await page.waitForFunction(() => "__postapadTest" in globalThis && "__postapadEditor" in window);
}

/** Page one with a note that holds `text`; page two (same profile) is open too. */
async function twoPages(page: Page, context: import("@playwright/test").BrowserContext) {
  await open(page);
  await page.getByTestId("new-note").click();
  await expect(content(page)).toHaveAttribute("contenteditable", "true");
  const id = (await ids(page))[0]!;
  await content(page).click();
  await page.keyboard.type("alpha", { delay: 20 });
  await expect.poll(async () => body(await text(page, id))).toBe("alpha");
  const second = await context.newPage();
  await open(second);
  return { id, second };
}

test("a note held in one tab is read-only in the other; other notes stay editable there", async ({
  page,
  context,
}) => {
  const { id, second } = await twoPages(page, context);
  await expect(second.getByTestId("banner-other-tab")).toHaveCount(0);
  await second.getByTestId("note-row").first().click();
  await expect(second.getByTestId("banner-other-window")).toBeVisible();
  await expect(content(second)).toHaveAttribute("contenteditable", "false");
  await expect(second.getByTestId("banner-take-over")).toBeVisible();
  // The vault is not read-only there: a new note can be made and typed into, while the first tab keeps editing.
  await second.getByTestId("new-note").click();
  await expect(content(second)).toHaveAttribute("contenteditable", "true");
  await second.keyboard.type("beta", { delay: 20 });
  await expect.poll(async () => (await ids(second)).length).toBe(2);
  await content(page).click();
  await page.keyboard.press("Control+End");
  await page.keyboard.type("!", { delay: 20 });
  await expect.poll(async () => body(await text(page, id))).toBe("alpha!");
});

test("take over moves editing; text typed in the first tab just before is kept", async ({
  page,
  context,
}) => {
  const { id, second } = await twoPages(page, context);
  await second.getByTestId("note-row").first().click();
  await expect(second.getByTestId("banner-other-window")).toBeVisible();
  await content(page).click();
  await page.keyboard.press("Control+End");
  await page.keyboard.type(" more", { delay: 10 }); // not saved yet when the request arrives
  await second.getByTestId("banner-take-over").click();
  await expect(content(second)).toHaveAttribute("contenteditable", "true");
  await expect.poll(() => editorValue(second)).toContain("alpha more");
  await expect(content(page)).toHaveAttribute("contenteditable", "false");
  await expect(page.getByTestId("banner-other-window")).toContainText("moved");
  await content(second).click();
  await second.keyboard.press("Control+End");
  await second.keyboard.type("!", { delay: 20 });
  await expect.poll(async () => body(await text(second, id))).toBe("alpha more!");
  // The first tab can take it back (its own Take over button).
  await page.getByTestId("banner-take-over").click();
  await expect(content(page)).toHaveAttribute("contenteditable", "true");
  await expect.poll(() => editorValue(page)).toContain("alpha more!");
});

test("a window that does not answer is overruled; its unsaved text is not lost or written over", async ({
  page,
  context,
}) => {
  const { id, second } = await twoPages(page, context);
  await second.getByTestId("note-row").first().click();
  await expect(second.getByTestId("banner-other-window")).toBeVisible();
  await call(page, "ignoreHandoff", true);
  await content(page).click();
  await page.keyboard.press("Control+End");
  await page.keyboard.type(" late", { delay: 10 });
  await second.getByTestId("banner-take-over").click();
  await expect(content(second)).toHaveAttribute("contenteditable", "true");
  await expect(content(page)).toHaveAttribute("contenteditable", "false");
  // Whatever order the writes landed in, the typed words are stored (or kept as a copy); none is dropped.
  await expect
    .poll(async () => {
      const all = await Promise.all((await ids(second)).map((i) => text(second, i)));
      return all.some((t) => t.includes(" late"));
    })
    .toBe(true);
  expect(await editorValue(page)).toContain("late");
  expect(id).toBeTruthy();
});

test("a save in flight is waited for; when it does not end, nothing is forced and Retry works", async ({
  page,
  context,
}) => {
  const { second } = await twoPages(page, context);
  await second.getByTestId("note-row").first().click();
  await expect(second.getByTestId("banner-other-window")).toBeVisible();
  await call(page, "holdWrites", true);
  await content(page).click();
  await page.keyboard.press("Control+End");
  await page.keyboard.type(" slow", { delay: 10 });
  await page.waitForTimeout(900); // the debounced save starts and hangs
  await second.getByTestId("banner-take-over").click();
  await expect(second.getByTestId("banner-takeover-failed")).toContainText("saving", {
    timeout: 8000,
  });
  await expect(content(second)).toHaveAttribute("contenteditable", "false");
  await call(page, "holdWrites", false);
  await second.getByTestId("banner-takeover-retry").click();
  await expect(content(second)).toHaveAttribute("contenteditable", "true");
  await expect.poll(() => editorValue(second)).toContain("alpha slow");
});

test("moving a note to the Trash asks the window that edits it first; its unsaved text ends up in the trashed note", async ({
  page,
  context,
}) => {
  const { id, second } = await twoPages(page, context);
  await second.getByTestId("note-row").first().click();
  await expect(second.getByTestId("banner-other-window")).toBeVisible();
  await content(page).click();
  await page.keyboard.press("Control+End");
  await page.keyboard.type(" unsaved", { delay: 10 }); // not saved yet when the request arrives
  await second.getByRole("button", { name: "Move note to trash" }).click();
  await expect.poll(async () => body(await text(second, id))).toBe("alpha unsaved");
  await expect(second.getByText("Moved to trash")).toBeVisible();
  // The first window did not lose its text to a copy: the note it showed is the trashed note.
  await expect(page.getByTestId("banner-trashed")).toBeVisible();
  expect((await ids(second)).length).toBe(1);
});
