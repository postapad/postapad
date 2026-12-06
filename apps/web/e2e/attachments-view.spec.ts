import type { Page } from "@playwright/test";
import { expect, test } from "./fixtures";

// The Attachments view: lists every stored file with its note, size and total; search and filters; Open/Save/Insert;
// dragging a row into the editor; Delete moves an unused file to the trash and Restore brings it back.

interface EditorHook {
  getValue(): string;
  setValue(text: string): void;
  setSelection(from: number, to?: number): void;
}
interface TestHook {
  ids(): string[];
  blobNames(id: string): Promise<string[]>;
}
const value = (page: Page) =>
  page.evaluate(() =>
    (window as unknown as { __postapadEditor: EditorHook }).__postapadEditor.getValue(),
  );
const setValue = (page: Page, text: string) =>
  page.evaluate(
    (t) => (window as unknown as { __postapadEditor: EditorHook }).__postapadEditor.setValue(t),
    text,
  );
const caretAtEnd = (page: Page) =>
  page.evaluate(() => {
    const e = (window as unknown as { __postapadEditor: EditorHook }).__postapadEditor;
    e.setSelection(e.getValue().length);
  });
const blobNames = (page: Page, index: number) =>
  page.evaluate((i) => {
    const h = (window as unknown as { __postapadTest: TestHook }).__postapadTest;
    return h.blobNames(h.ids()[i]!);
  }, index);
const rows = (page: Page) => page.getByTestId("attachment-row");
const rowOf = (page: Page, name: string) => rows(page).filter({ hasText: name });

async function attach(page: Page, name: string, body: string) {
  const chooser = page.waitForEvent("filechooser");
  await page.getByRole("menuitem", { name: "Insert" }).click();
  await page.getByRole("menuitem", { name: /Attach file/ }).click();
  await (await chooser).setFiles({ name, mimeType: "text/plain", buffer: Buffer.from(body) });
}

test.beforeEach(async ({ page }) => {
  await page.addInitScript(() => {
    (window as unknown as { __postapadE2E: boolean }).__postapadE2E = true;
  });
  await page.goto("/");
  await page.waitForFunction(() => "__postapadEditor" in window && "__postapadTest" in window);
});

test("lists, filters, inserts, drags and deletes attachments", async ({ page, browserName }) => {
  // Note one: one embedded file and one that no line shows.
  await page.getByTestId("new-note").click();
  await expect(page.locator(".editor-host .cm-content")).toHaveAttribute("contenteditable", "true");
  await page.getByTestId("mode-formatted").click();
  await setValue(page, "# First\n");
  await caretAtEnd(page);
  await attach(page, "kept.txt", "kept text");
  await expect.poll(() => value(page)).toContain("![[kept.txt]]");
  await page.evaluate(() => {
    const h = (
      window as unknown as {
        __postapadTest: TestHook & { putBlob(id: string, n: string, b: number[]): Promise<void> };
      }
    ).__postapadTest;
    return h.putBlob(h.ids()[0]!, "loose.txt", [108, 111, 111, 115, 101]);
  });
  await expect.poll(() => blobNames(page, 0)).toEqual(["kept.txt", "loose.txt"]);

  // Note two is the open note.
  await page.getByTestId("new-note").click();
  await expect(page.getByTestId("note-row")).toHaveCount(2);
  await page.evaluate(() => {
    const h = (
      window as unknown as {
        __postapadTest: TestHook & { setBody(id: string, body: string): Promise<void> };
      }
    ).__postapadTest;
    return h.setBody(h.ids()[1]!, "# Second\nalpha\nbeta\n");
  });
  await expect.poll(() => value(page)).toBe("# Second\nalpha\nbeta\n");

  await page.getByRole("menuitem", { name: "View" }).click();
  await page.getByRole("menuitem", { name: /Show attached files/ }).click();
  const view = page.getByTestId("attachments-view");
  await expect(view).toBeVisible();
  await expect(page.getByTestId("attachments-intro")).toContainText("this device");
  await expect(page.getByTestId("attachments-intro")).toContainText(".zip");
  await expect(rows(page)).toHaveCount(2);
  await expect(page.getByTestId("attachments-total")).toContainText("2 files");
  await expect(rowOf(page, "kept.txt")).toContainText("First");

  // Search and the unused filter.
  await page.getByTestId("attachments-search").fill("loose");
  await expect(rows(page)).toHaveCount(1);
  await page.getByTestId("attachments-search").fill("");
  await page.getByTestId("attachments-filter").selectOption("unused");
  await expect(rows(page)).toHaveCount(1);
  await expect(rowOf(page, "loose.txt")).toHaveCount(1);
  await page.getByTestId("attachments-filter").selectOption("all");

  // A file that a note shows cannot be deleted.
  await expect(rowOf(page, "kept.txt").getByTestId("attachment-delete")).toBeDisabled();

  // Insert into the open note copies the file and writes the embed.
  await caretAtEnd(page);
  await rowOf(page, "kept.txt").getByTestId("attachment-insert").click();
  await expect.poll(() => value(page)).toContain("![[kept.txt]]");
  await expect.poll(() => blobNames(page, 1)).toEqual(["kept.txt"]);

  // Dragging a row into the editor inserts the embed after the line at the drop point.
  const line = page.locator(".editor-host .cm-line").filter({ hasText: "alpha" });
  const box = (await line.boundingBox())!;
  if (browserName === "webkit") {
    // Playwright's WebKit does not run native drag and drop with custom drag data: insert by the button instead.
    await rowOf(page, "loose.txt").first().getByTestId("attachment-insert").click();
    await expect.poll(() => value(page)).toContain("![[loose.txt]]");
  } else {
    await rowOf(page, "loose.txt")
      .first()
      .dragTo(line, { targetPosition: { x: 60, y: box.height / 2 } });
    await expect.poll(() => value(page)).toMatch(/alpha\n!\[\[loose\.txt\]\]\nbeta/);
  }
  await expect.poll(() => blobNames(page, 1)).toEqual(["kept.txt", "loose.txt"]);

  // Delete: confirm, then it is listed under Deleted and still stored; Restore brings it back.
  await page.getByTestId("attachments-search").fill("loose");
  const loose = rows(page).filter({ hasText: "First" });
  await loose.getByTestId("attachment-delete").click();
  await loose.getByTestId("attachment-delete-confirm").click();
  await expect(rows(page)).toHaveCount(1); // the copy in the second note stays
  await page.getByTestId("attachments-filter").selectOption("deleted");
  await expect(rows(page)).toHaveCount(1);
  expect(await blobNames(page, 0)).toEqual(["kept.txt"]);
  await rows(page).getByTestId("attachment-restore").click();
  await expect(rows(page)).toHaveCount(0);
  await page.getByTestId("attachments-filter").selectOption("all");
  await page.getByTestId("attachments-search").fill("");
  await expect(rows(page).filter({ hasText: "First" })).toHaveCount(2);
});
