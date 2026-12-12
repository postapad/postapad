// "Edit one note in several windows at once" (off by default): with it on, two pages of one profile on the same
// note both edit it, see each other's text, keep their own undo, list each other in the toolbar ("Also open in 1
// other window") with Show and Close, and a page that goes away hands hosting to the other without losing text.
import type { BrowserContext, Page } from "@playwright/test";
import { expect, test } from "./fixtures";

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
  page.evaluate(() =>
    (window as unknown as { __postapadEditor: { getValue(): string } }).__postapadEditor.getValue(),
  );
const body = (full: string) => full.replace(/^---\r?\n[\s\S]*?\r?\n---\r?\n/, "");

async function open(page: Page, share: boolean): Promise<void> {
  await page.addInitScript((on) => {
    (window as unknown as { __postapadE2E: boolean }).__postapadE2E = true;
    let s: Record<string, unknown> = {};
    try {
      s = JSON.parse(localStorage.getItem("postapad:settings") ?? "{}") as Record<string, unknown>;
    } catch {
      // a fresh profile
    }
    localStorage.setItem("postapad:settings", JSON.stringify({ ...s, windowsShareNotes: on }));
  }, share);
  await page.goto("/");
  await page.waitForFunction(() => "__postapadTest" in globalThis && "__postapadEditor" in window);
}

/** Page one makes a note with "alpha"; page two opens the same note. */
async function shared(page: Page, context: BrowserContext) {
  await open(page, true);
  await page.getByTestId("new-note").click();
  await expect(content(page)).toHaveAttribute("contenteditable", "true");
  const id = (await ids(page))[0]!;
  await content(page).click();
  await page.keyboard.type("alpha", { delay: 20 });
  await expect.poll(async () => body(await text(page, id))).toBe("alpha");
  const second = await context.newPage();
  await open(second, true);
  await second.getByTestId("note-row").first().click();
  await expect(second.getByTestId("shared-windows-chip")).toHaveText("Also open in 1 other window");
  await expect(content(second)).toHaveAttribute("contenteditable", "true");
  await expect.poll(() => editorValue(second)).toContain("alpha");
  return { id, second };
}

test("two windows on one note both edit it, see each other's text, and the file follows", async ({
  page,
  context,
}) => {
  const { id, second } = await shared(page, context);
  await expect(page.getByTestId("shared-windows-chip")).toHaveText("Also open in 1 other window");
  await expect(second.getByTestId("banner-other-window")).toHaveCount(0);
  await content(page).click();
  await page.keyboard.press("Control+End");
  await page.keyboard.type(" one", { delay: 20 });
  await expect.poll(() => editorValue(second)).toContain("alpha one");
  await content(second).click();
  await second.keyboard.press("Control+End");
  await second.keyboard.type(" two", { delay: 20 });
  await expect.poll(() => editorValue(page)).toContain("alpha one two");
  await expect.poll(async () => body(await text(page, id))).toBe("alpha one two");
  // Undo is per window: the first page's undo takes back only its own words.
  await content(page).click();
  await page.keyboard.press("Control+z");
  await expect.poll(() => editorValue(page)).toContain("alpha two");
  await expect.poll(() => editorValue(second)).toContain("alpha two");
  await expect.poll(async () => body(await text(second, id))).toBe("alpha two");
  expect(await ids(page)).toHaveLength(1); // no Conflict: copy
});

test("Close from the toolbar list: the main window leaves the note; the chip goes away", async ({
  page,
  context,
}) => {
  const { id, second } = await shared(page, context);
  await content(second).click();
  await second.keyboard.press("Control+End");
  await second.keyboard.type(" kept", { delay: 20 });
  await page.getByTestId("shared-windows-chip").click();
  await expect(page.getByTestId("shared-window")).toHaveCount(1);
  await expect(page.getByTestId("shared-window")).toContainText("Main window");
  await page.getByTestId("shared-window-show").click();
  await page.getByTestId("shared-window-close").click();
  await expect(page.getByTestId("shared-windows-chip")).toHaveCount(0);
  await expect.poll(async () => body(await text(page, id))).toBe("alpha kept");
  await expect.poll(() => editorValue(page)).toContain("alpha kept");
  // Back to one window: this one saves on its own again.
  await content(page).click();
  await page.keyboard.press("Control+End");
  await page.keyboard.type("!", { delay: 20 });
  await expect.poll(async () => body(await text(page, id))).toBe("alpha kept!");
});

test("the hosting window goes away: the other one hosts and nothing typed is lost", async ({
  page,
  context,
}) => {
  const { id, second } = await shared(page, context);
  await content(page).click();
  await page.keyboard.press("Control+End");
  await page.keyboard.type(" host", { delay: 20 });
  await expect.poll(() => editorValue(second)).toContain("alpha host");
  await page.close();
  await expect(second.getByTestId("shared-windows-chip")).toHaveCount(0);
  await content(second).click();
  await second.keyboard.press("Control+End");
  await second.keyboard.type(" guest", { delay: 20 });
  await expect(content(second)).toHaveAttribute("contenteditable", "true");
  await expect.poll(async () => body(await text(second, id))).toBe("alpha host guest");
  expect(await ids(second)).toHaveLength(1); // no Conflict: copy
});

test("option off: the second window is read-only with Take over, and no toolbar chip", async ({
  page,
  context,
}) => {
  await open(page, false);
  await page.getByTestId("new-note").click();
  await content(page).click();
  await page.keyboard.type("solo", { delay: 20 });
  const second = await context.newPage();
  await open(second, false);
  await second.getByTestId("note-row").first().click();
  await expect(second.getByTestId("banner-other-window")).toBeVisible();
  await expect(content(second)).toHaveAttribute("contenteditable", "false");
  await expect(second.getByTestId("shared-windows-chip")).toHaveCount(0);
  await expect(page.getByTestId("shared-windows-chip")).toHaveCount(0);
});
