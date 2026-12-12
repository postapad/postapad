import { expect, test } from "./fixtures";
import type { Page } from "@playwright/test";

type Hook = { setBody(id: string, body: string): Promise<void>; ids(): string[] };

async function newNote(page: Page, body: string): Promise<string> {
  const before = await page.locator("[data-testid=note-row]").count();
  await page.getByTestId("new-note").click();
  await expect(page.getByTestId("note-row")).toHaveCount(before + 1);
  const ids = await page.evaluate(() =>
    (globalThis as unknown as { __postapadTest: Hook }).__postapadTest.ids(),
  );
  const id = ids[ids.length - 1]!;
  await page.evaluate(
    ([i, b]) => (globalThis as unknown as { __postapadTest: Hook }).__postapadTest.setBody(i!, b!),
    [id, body],
  );
  return id;
}

const row = (page: Page, title: string) =>
  page.getByTestId("note-row").filter({ hasText: title }).locator(".note-open").first(); // two panes may list a note

async function expectSidebarOnly(page: Page) {
  await expect(page.locator(".shell")).toHaveAttribute("data-detached", "true");
  await expect(page.getByTestId("editor-pane")).toBeHidden();
  await expect(page.getByTestId("sidebar")).toBeVisible();
}

async function expectExpanded(page: Page) {
  await expect(page.locator(".shell")).not.toHaveAttribute("data-detached", "true");
  await expect(page.getByTestId("editor-pane")).toBeVisible();
  await expect(page.getByTestId("sidebar")).toBeVisible();
}

test.beforeEach(async ({ page }) => {
  await page.goto("/");
  await page.waitForFunction(() => "__postapadTest" in globalThis);
});

test("double-clicking a note opens it in its own window and leaves only the sidebar", async ({
  page,
}) => {
  await newNote(page, "Gamma\nbody");
  await newNote(page, "Delta\nbody");
  const popup = page.waitForEvent("popup");
  await row(page, "Gamma").dblclick();
  const w = await popup;
  await expect(w.getByTestId("note-window")).toHaveAttribute("data-state", "ready");
  await expect(w.locator(".cm-content")).toContainText("Gamma");
  await expectSidebarOnly(page);
  // The first click of the double click opened the note here; it must not bring the window back.
  await expect(page.locator(".shell")).toHaveAttribute("data-detached", "true");

  // Picking another note brings the editor back with that note.
  await row(page, "Delta").click();
  await expectExpanded(page);
  await expect(page.locator(".editor-pane .cm-content")).toContainText("Delta");
  await w.close();
});

test("the toolbar button detaches the open note; picking it again shows it here", async ({
  page,
}) => {
  await newNote(page, "Epsilon\nbody"); // a new note is the open one; a row click would open it after a moment
  await expect(page.locator(".editor-pane .cm-content")).toContainText("Epsilon");
  const popup = page.waitForEvent("popup");
  await page.getByTestId("detach-note").click();
  const w = await popup;
  await expect(w.getByTestId("note-window")).toHaveAttribute("data-state", "ready");
  await expectSidebarOnly(page);
  // The note window has no detach button of its own.
  await expect(w.getByTestId("detach-note")).toBeHidden();

  // The same note again: the main window comes back and leaves the note to its window.
  await row(page, "Epsilon").click();
  await expectExpanded(page);
  await expect(page.getByTestId("banner-other-window")).toBeVisible();
  await w.close();
});

test("the sidebar button hides the sidebar on a wide window and brings back a sidebar-only window", async ({
  page,
}) => {
  await newNote(page, "Zeta\nbody");
  const toggle = page.getByTestId("sidebar-toggle");
  await expect(toggle).toBeVisible();
  await toggle.click();
  await expect(page.getByTestId("sidebar")).toHaveCount(0);
  await expect(page.getByTestId("editor-pane")).toBeVisible();
  await toggle.click();
  await expect(page.getByTestId("sidebar")).toBeVisible();

  await expect(page.locator(".editor-pane .cm-content")).toContainText("Zeta");
  const popup = page.waitForEvent("popup");
  await page.getByTestId("detach-note").click();
  const w = await popup;
  await expectSidebarOnly(page);
  await toggle.click();
  await expectExpanded(page);
  await w.close();
});
