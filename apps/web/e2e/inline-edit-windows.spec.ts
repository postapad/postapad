// "Edit inline" with "Edit one note in several windows at once" on: a note edited in an inline box of the main window
// and opened in a note window of its own. The box edits the note without sharing it, so the note window shows it as
// with the option off: read-only, following what the box stores, with Take over editing and Show that window.
import type { Page } from "@playwright/test";
import { expect, test } from "./fixtures";

interface Hook {
  setBody(id: string, body: string): Promise<void>;
  text(id: string): Promise<string>;
  ids(): string[];
}
const ids = (page: Page) =>
  page.evaluate(() => (globalThis as unknown as { __postapadTest: Hook }).__postapadTest.ids());
const textOf = (page: Page, id: string) =>
  page.evaluate(
    (i) => (globalThis as unknown as { __postapadTest: Hook }).__postapadTest.text(i),
    id,
  );
const body = (full: string) => full.replace(/^---\r?\n[\s\S]*?\r?\n---\r?\n/, "");

async function open(page: Page, path = "/"): Promise<void> {
  await page.addInitScript(() => {
    (window as unknown as { __postapadE2E: boolean }).__postapadE2E = true;
    let s: Record<string, unknown> = {};
    try {
      s = JSON.parse(localStorage.getItem("postapad:settings") ?? "{}") as Record<string, unknown>;
    } catch {
      // a fresh profile
    }
    localStorage.setItem("postapad:settings", JSON.stringify({ ...s, windowsShareNotes: true }));
  });
  await page.goto(path);
}

async function newNote(page: Page, text: string): Promise<string> {
  const before = await page.getByTestId("note-row").count();
  await page.getByTestId("new-note").click();
  await expect(page.getByTestId("note-row")).toHaveCount(before + 1);
  const id = (await ids(page)).at(-1)!;
  await page.evaluate(
    ([i, b]) => (globalThis as unknown as { __postapadTest: Hook }).__postapadTest.setBody(i!, b!),
    [id, text],
  );
  return id.toUpperCase();
}

test("a note window for a note edited in an inline box follows it and can take it over", async ({
  page,
  context,
}) => {
  await open(page);
  await page.waitForFunction(() => "__postapadTest" in globalThis);
  const target = await newNote(page, "# Target\n\nshared\n");
  await newNote(page, `# Host\n\n![[${target}|Target]]\n\nafter\n`);
  await page.getByTestId("mode-formatted").click();
  await page.getByTestId("embed-edit-toggle").click();
  const box = page.getByTestId("note-embed-inline");
  await expect(box).toHaveAttribute("data-state", "ready");

  const win = await context.newPage();
  await open(win, `/?view=note&note=${target}`);
  await expect(win.getByTestId("note-window")).toHaveAttribute("data-state", "ready");
  const winText = win.locator(".editor-host .cm-content").first();
  await expect(win.getByTestId("banner-other-window")).toBeVisible();
  await expect(win.getByTestId("banner-show-window")).toBeVisible();
  await expect(winText).toHaveAttribute("contenteditable", "false");

  // The box keeps editing; the note window shows what it stores.
  await box.locator(".cm-line", { hasText: "shared" }).click();
  await page.keyboard.press("End");
  await page.keyboard.type(" inline", { delay: 20 });
  await expect
    .poll(async () => body(await textOf(page, target)))
    .toBe("# Target\n\nshared inline\n");
  await expect(winText).toContainText("shared inline");

  // Take over in the note window: it edits; the box shows the note moved.
  await win.getByTestId("banner-take-over").click();
  await expect(winText).toHaveAttribute("contenteditable", "true");
  await expect(box).toHaveAttribute("data-readonly", "moved");
  await winText.click();
  await win.keyboard.press("Control+End");
  await win.keyboard.type("from the window", { delay: 0 });
  await expect
    .poll(async () => body(await textOf(page, target)))
    .toBe("# Target\n\nshared inline\nfrom the window");
  await expect(box.locator(".cm-content")).toContainText("from the window");

  // And back to the box: the note window is read-only again and follows the box once more.
  await box.getByTestId("note-embed-take-over").click();
  await expect(box).toHaveAttribute("data-state", "ready");
  await expect(win.getByTestId("banner-other-window")).toBeVisible();
  await expect(winText).toHaveAttribute("contenteditable", "false");
  await box.locator(".cm-line", { hasText: "from the window" }).click();
  await page.keyboard.press("End");
  await page.keyboard.type("!", { delay: 20 });
  await expect(winText).toContainText("from the window!");
  expect(await ids(page)).toHaveLength(2); // no Conflict: copy
});
