// The sidebar in a window of its own (Chromium only): the main window keeps only the editor, a note picked in the
// sidebar window opens in the main window (also a new note), the window marks the main window's note, detaching a note
// leaves the main window's editor in place, the window waits while the main window reloads, and closing it (or
// "Put the sidebar back") brings the sidebar back into the main window.
import type { Page } from "@playwright/test";
import { expect, test } from "./fixtures";

declare global {
  interface Window {
    __postapadTest: { createInGroup(group: string, title: string): Promise<string> };
  }
}

test.beforeEach(({ browserName }) => {
  test.skip(browserName !== "chromium", "Chromium only");
});

async function seed(page: Page): Promise<void> {
  await page.goto("/");
  await page.waitForFunction(() => "__postapadTest" in globalThis);
  await page.evaluate(async () => {
    const h = window.__postapadTest;
    await h.createInGroup("alpha", "One\nfirst body");
    await h.createInGroup("", "Two\nsecond body");
  });
  await expect(page.getByTestId("note-row")).toHaveCount(2);
}

async function detachSidebar(page: Page): Promise<Page> {
  const popup = page.waitForEvent("popup");
  await page.getByTestId("sidebar-detach").click();
  const w = await popup;
  await expect(w.getByTestId("sidebar-window")).toHaveAttribute("data-state", "live");
  await expect(page.getByTestId("sidebar")).toHaveCount(0); // only the editor is left here
  await expect(page.getByTestId("editor-pane")).toBeVisible();
  return w;
}

const row = (p: Page, title: string) => p.getByTestId("note-row").filter({ hasText: title });
const mainText = (page: Page) => page.locator(".editor-pane .cm-content");

test("a note picked in the sidebar window opens in the main window; closing the window docks the sidebar", async ({
  page,
}) => {
  test.setTimeout(90_000); // every click in a popup waits for it to be stable, which takes a second or two
  await seed(page);
  const w = await detachSidebar(page);

  // Its title bar is a drag region, and it has no detach button of its own.
  const region = await w
    .getByTestId("win-bar")
    .evaluate(
      (el) =>
        getComputedStyle(el).getPropertyValue("-webkit-app-region") ||
        getComputedStyle(el).getPropertyValue("app-region"),
    );
  expect(region).toBe("drag");
  await expect(w.getByTestId("sidebar-detach")).toHaveCount(0);

  await row(w, "One").locator(".note-open").click();
  await expect(mainText(page)).toContainText("first body");
  await expect(row(w, "One")).toHaveAttribute("data-selected", "true");
  await row(w, "Two").locator(".note-open").click();
  await expect(mainText(page)).toContainText("second body");
  await expect(row(w, "Two")).toHaveAttribute("data-selected", "true");

  // A new note made in the window opens in the main window.
  await w.getByTestId("new-note").click();
  await expect(w.getByTestId("note-row")).toHaveCount(3);
  await expect(page.locator(".editor-pane .cm-content")).not.toContainText("second body");

  // The sidebar toggle in the main window does not bring a second sidebar here while the window has it.
  await page.getByTestId("sidebar-toggle").click();
  await expect(page.getByTestId("sidebar")).toHaveCount(0);

  await w.close();
  await expect(page.getByTestId("sidebar")).toBeVisible();
  await expect(page.getByTestId("note-row")).toHaveCount(3);
  await expect(page.getByTestId("reopen-sidebar-bar")).toHaveCount(0); // closed by the user: not offered again
});

test("detaching a note keeps the editor here; the window waits through a main reload; Put back closes it", async ({
  page,
  context,
}) => {
  test.setTimeout(90_000);
  await seed(page);
  const w = await detachSidebar(page);
  await row(w, "One").locator(".note-open").click();
  await expect(mainText(page)).toContainText("first body");

  // The note moves into its own window; the main window has no sidebar to shrink to, so its editor stays.
  const popup = page.waitForEvent("popup");
  await page.getByTestId("detach-note").click();
  const nw = await popup;
  await expect(nw.getByTestId("note-window")).toHaveAttribute("data-state", "ready");
  await expect(page.locator(".shell")).not.toHaveAttribute("data-detached", "true");
  await expect(page.getByTestId("editor-pane")).toBeVisible();
  await nw.close();

  const pagesBefore = context.pages().length;
  await page.reload();
  await page.waitForFunction(() => "__postapadTest" in globalThis);
  await expect(w.getByTestId("sidebar-window")).toHaveAttribute("data-state", "live");
  await expect(page.getByTestId("sidebar")).toHaveCount(0);
  expect(context.pages().length).toBe(pagesBefore); // no second window
  await row(w, "Two").locator(".note-open").click();
  await expect(mainText(page)).toContainText("second body");

  const closed = w.waitForEvent("close");
  await page.keyboard.press("Control+Shift+P");
  await page.getByRole("dialog").getByRole("combobox").fill("Put the sidebar back");
  await page.keyboard.press("Enter");
  await closed;
  await expect(page.getByTestId("sidebar")).toBeVisible();
});
