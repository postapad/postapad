// An outside link dropped or pasted into the editor never navigates the app window (I-14).
import type { Page } from "@playwright/test";
import { expect, test } from "./fixtures";

const LINK = "https://example.invalid/x";
const content = (page: Page) => page.locator(".editor-host .cm-content");
const editorValue = (page: Page) =>
  page.evaluate(() =>
    (window as unknown as { __postapadEditor: { getValue(): string } }).__postapadEditor.getValue(),
  );

async function openNoteEditor(page: Page): Promise<void> {
  await page.addInitScript(() => {
    (window as unknown as { __postapadE2E: boolean }).__postapadE2E = true;
  });
  await page.goto("/");
  await page.waitForFunction(() => "__postapadEditor" in window);
  await page.getByTestId("new-note").click();
  await expect(content(page)).toHaveAttribute("contenteditable", "true");
  await content(page).click();
}

/** After the interaction, the same document must still accept typing: a navigation would have replaced it. */
async function expectSameDocument(page: Page, before: string, opened: () => number): Promise<void> {
  await page.keyboard.type("Z");
  await expect.poll(() => editorValue(page)).toContain("Z");
  expect(page.url()).toBe(before);
  expect(opened(), "new windows opened").toBe(0);
}

test("dragging an outside link into the editor does not navigate the app window", async ({
  page,
  context,
}) => {
  await openNoteEditor(page);
  const before = page.url();
  let opened = 0;
  context.on("page", () => opened++);
  // A plain link element on the page: a real mouse drag of it carries text/uri-list and text/plain.
  await page.evaluate((href) => {
    const a = document.createElement("a");
    a.id = "outside-link";
    a.href = href;
    a.textContent = "outside link";
    Object.assign(a.style, { position: "fixed", left: "8px", top: "8px", zIndex: "9999" });
    document.body.append(a);
  }, LINK);
  await page.dragAndDrop("#outside-link", ".editor-host .cm-content");
  await expectSameDocument(page, before, () => opened);
});

test("pasting an outside link into the editor does not navigate the app window", async ({
  page,
  context,
}) => {
  await openNoteEditor(page);
  const before = page.url();
  let opened = 0;
  context.on("page", () => opened++);
  await page.evaluate((href) => {
    const data = new DataTransfer();
    data.setData("text/uri-list", href);
    data.setData("text/plain", href);
    const target = document.querySelector(".editor-host .cm-content") as HTMLElement;
    target.dispatchEvent(
      new ClipboardEvent("paste", { clipboardData: data, bubbles: true, cancelable: true }),
    );
  }, LINK);
  await expectSameDocument(page, before, () => opened);
});
