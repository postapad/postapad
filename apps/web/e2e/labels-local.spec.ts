import type { Page } from "@playwright/test";
import { expect, stampsOff, test } from "./fixtures";

// Note-local labels: bracket text made a label "in this note only" is a chip in that note (dashed), never a
// dashboard chip, until the Labels dialog moves it to all notes.

type Hook = {
  setBody(id: string, body: string): Promise<void>;
  ids(): string[];
};
type EditorHook = { setSelection(from: number, to?: number): void; getValue(): string };
const hook = <T>(page: Page, fn: (h: Hook, a: string[]) => Promise<T> | T, args: string[] = []) =>
  page.evaluate(
    ([src, a]) =>
      new Function("h", "a", `return (${src})(h, a)`)(
        (globalThis as unknown as { __postapadTest: Hook }).__postapadTest,
        a,
      ) as Promise<T>,
    [fn.toString(), args] as [string, string[]],
  );

async function newNote(page: Page, body: string): Promise<void> {
  const before = await page.locator("[data-testid=note-row]").count();
  await page.getByTestId("new-note").click();
  await expect(page.getByTestId("note-row")).toHaveCount(before + 1);
  const ids = await hook(page, (h) => h.ids());
  await hook(page, (h, a) => h.setBody(a[0]!, a[1]!), [ids[ids.length - 1]!, body]);
}

test("a label made for one note stays off the dashboard until it is used in all notes", async ({
  page,
}) => {
  await stampsOff(page);
  await page.addInitScript(() => {
    (window as unknown as { __postapadE2E: boolean }).__postapadE2E = true;
  });
  await page.goto("/");
  await page.waitForFunction(() => "__postapadTest" in globalThis);
  await newNote(page, "Beta\n[draft] elsewhere\n");
  await newNote(page, "Alpha\n[draft] plan\n");
  const editor = page.locator(".cm-content");
  await expect(editor).toContainText("Alpha");
  await page.waitForFunction(() => "__postapadEditor" in globalThis);
  await page.evaluate(() => {
    const ed = (globalThis as unknown as { __postapadEditor: EditorHook }).__postapadEditor;
    ed.setSelection(ed.getValue().indexOf("[draft]") + 2);
  });

  await page.getByRole("menuitem", { name: "Labels" }).click();
  await page.getByRole("menuitem", { name: 'Make "draft" a label in this note only' }).click();
  const local = editor.locator(".cm-md-label-local");
  await expect(local).toHaveCount(1);
  await expect(local).toHaveText(/draft/);

  await page.getByTestId("open-dashboard").click();
  await expect(page.getByTestId("dash-row")).toHaveCount(2);
  const chips = page.locator(".dash-chip-name");
  await expect(chips.filter({ hasText: "draft" })).toHaveCount(0);

  await page.getByRole("menuitem", { name: "Labels" }).click();
  await page.getByRole("menuitem", { name: /Edit label definitions/ }).click();
  const dialog = page.getByTestId("labels-dialog");
  const item = dialog.getByTestId("label-local-item").filter({ hasText: "[draft]" });
  await expect(item).toHaveCount(1);
  await item.getByTestId("label-local-promote").click();
  await expect(dialog.getByTestId("label-local-item")).toHaveCount(0);
  await expect(dialog.getByTestId("label-name").last()).toHaveValue("draft");
  await dialog.getByRole("button", { name: "Close" }).click();
  // Now a label of every note: both notes show it on the dashboard.
  await expect(chips.filter({ hasText: "draft" })).toHaveCount(2);

  // And back: keeping it in the open note only asks first, naming what happens to the other notes.
  await page.getByRole("menuitem", { name: "Labels" }).click();
  await page.getByRole("menuitem", { name: /Edit label definitions/ }).click();
  const row = dialog.getByTestId("label-def").last();
  await row.getByTestId("label-demote").click();
  const confirm = dialog.getByTestId("label-demote-confirm");
  await expect(confirm).toContainText("Other notes keep the text [draft]");
  await confirm.getByTestId("label-demote-cancel").click();
  await expect(confirm).toHaveCount(0);
  await expect(dialog.getByTestId("label-name").last()).toHaveValue("draft");
  await row.getByTestId("label-demote").click();
  await confirm.getByTestId("label-demote-ok").click();
  await expect(dialog.getByTestId("label-local-item").filter({ hasText: "[draft]" })).toHaveCount(
    1,
  );
  await dialog.getByRole("button", { name: "Close" }).click();
  await expect(chips.filter({ hasText: "draft" })).toHaveCount(0);
});

test("pasting a label of this note only offers to paste it as text", async ({ page }) => {
  await stampsOff(page);
  await page.addInitScript(() => {
    (window as unknown as { __postapadE2E: boolean }).__postapadE2E = true;
  });
  await page.goto("/");
  await page.waitForFunction(() => "__postapadTest" in globalThis);
  await newNote(page, "Alpha\n[draft] plan\n");
  const editor = page.locator(".cm-content");
  await expect(editor).toContainText("Alpha");
  await page.waitForFunction(() => "__postapadEditor" in globalThis);
  await page.evaluate(() => {
    const ed = (globalThis as unknown as { __postapadEditor: EditorHook }).__postapadEditor;
    ed.setSelection(ed.getValue().indexOf("[draft]") + 2);
  });
  await page.getByRole("menuitem", { name: "Labels" }).click();
  await page.getByRole("menuitem", { name: 'Make "draft" a label in this note only' }).click();
  await expect(editor.locator(".cm-md-label-local")).toHaveCount(1);

  await editor.focus(); // focus first: a native focus() after a programmatic selection can move the caret in WebKit
  await page.evaluate(() => {
    const ed = (globalThis as unknown as { __postapadEditor: EditorHook }).__postapadEditor;
    ed.setSelection(ed.getValue().length);
  });
  await editor.evaluate((el) => {
    const data = new DataTransfer();
    data.setData("text/plain", "again [draft] here");
    el.dispatchEvent(new ClipboardEvent("paste", { clipboardData: data, bubbles: true }));
  });
  await expect(editor).toContainText("again");
  const toast = page.getByTestId("toast").filter({ hasText: "labels were pasted" });
  await expect(toast).toHaveCount(1);
  await toast.getByTestId("toast-action").click();
  await expect
    .poll(() =>
      page.evaluate(() =>
        (globalThis as unknown as { __postapadEditor: EditorHook }).__postapadEditor.getValue(),
      ),
    )
    .toContain("again \\[draft] here");
});
