import { expect, test } from "./fixtures";
import type { Page } from "@playwright/test";

// Quick open (Ctrl+Shift+F), the ">" switch to commands, Ctrl+P printing, the window finder (Ctrl+Alt+P), the dashboard search button,
// Ctrl+N inside a note window and the "reuse one window" setting.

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

async function detach(page: Page, title: string): Promise<Page> {
  await page.getByTestId("note-row").filter({ hasText: title }).click({ button: "right" });
  const popup = page.waitForEvent("popup");
  await page.getByTestId("note-menu-window").click();
  const w = await popup;
  await expect(w.getByTestId("note-window")).toHaveAttribute("data-state", "ready");
  await expect(w.locator(".cm-content")).toContainText(title);
  return w;
}

test.beforeEach(async ({ page }) => {
  await page.goto("/");
  await page.waitForFunction(() => "__postapadTest" in globalThis);
});

test("Ctrl+Shift+F finds a note by title and > switches to commands", async ({ page }) => {
  await newNote(page, "Alpha note\nbody");
  await newNote(page, "Beta note\nbody");
  await page.locator(".cm-content").click();
  await page.keyboard.press("Control+Shift+KeyF");
  const palette = page.getByTestId("command-palette");
  await expect(palette).toBeVisible();
  const box = palette.getByRole("combobox");
  await box.fill("alpha");
  await expect(palette.locator("[data-note]")).toHaveCount(1);
  await box.fill(">zoom");
  await expect(palette.locator("[data-command]").first()).toBeVisible();
  await expect(palette.locator("[data-note]")).toHaveCount(0);
  await box.fill("alpha");
  await page.keyboard.press("Enter");
  await expect(palette).toBeHidden();
  await expect(page.locator(".cm-content")).toContainText("Alpha note");
});

test("the command palette shortcut opens with > typed", async ({ page }) => {
  await page.keyboard.press("Control+Shift+KeyP");
  const box = page.getByTestId("command-palette").getByRole("combobox");
  await expect(box).toHaveValue(">");
  await expect(page.getByTestId("command-palette").locator("[data-command]").first()).toBeVisible();
});

test("deleting the > of the command palette turns it into note search", async ({ page }) => {
  await newNote(page, "Alpha note\nbody");
  await page.keyboard.press("Control+Shift+KeyP");
  const palette = page.getByTestId("command-palette");
  const box = palette.getByRole("combobox");
  await expect(box).toHaveValue(">");
  await page.keyboard.press("Backspace");
  await expect(box).toHaveValue("");
  await expect(palette.locator("[data-note]").first()).toBeVisible();
  await expect(palette.locator("[data-command]")).toHaveCount(0);
  await page.keyboard.type("alpha");
  await expect(palette.locator("[data-note]")).toHaveCount(1);
});

test("Ctrl+P prints the open note in the main window", async ({ page }) => {
  await newNote(page, "Print me\nbody");
  await page.locator(".cm-content").click();
  await page.keyboard.press("Control+KeyP");
  await expect(page.getByTestId("print-dialog")).toBeVisible();
  await expect(page.getByTestId("command-palette")).toBeHidden();
});

test("Ctrl+Alt+P lists the open windows", async ({ page }) => {
  await newNote(page, "Gamma note\nbody");
  const w = await detach(page, "Gamma");
  // The popup took the focus; the keys go to the main window only once it has it back.
  await page.bringToFront();
  await page.keyboard.press("Control+Alt+KeyP");
  const palette = page.getByTestId("command-palette");
  await expect(palette.locator("[data-window]")).toHaveCount(2);
  await expect(palette.getByRole("combobox")).toBeFocused();
  await expect(palette.locator("[data-window^='note:']")).toContainText("Gamma");
  await page.keyboard.press("Escape");
  await expect(palette).toBeHidden();
  await w.close();
});

test("the dashboard search button opens note search", async ({ page }) => {
  await newNote(page, "Gamma note\nbody");
  await page.getByTestId("open-dashboard").click();
  await page.getByTestId("dash-search").click();
  const palette = page.getByTestId("command-palette");
  await expect(palette.locator("[data-note]").first()).toBeVisible();
  await expect(palette.getByRole("combobox")).toHaveValue("");
});

test("Ctrl+N in a note window makes a new note in a new window", async ({ page }) => {
  await newNote(page, "Delta note\nbody");
  const w = await detach(page, "Delta");
  await w.locator(".cm-content").click();
  const popup = w.waitForEvent("popup");
  await w.keyboard.press("Alt+KeyN"); // a browser tab keeps Ctrl+N; Alt+N is the same command there
  const w2 = await popup;
  await expect(w2.getByTestId("note-window")).toHaveAttribute("data-state", "ready");
  await expect(page.getByTestId("note-row")).toHaveCount(2);
});

test("with Reuse one window a second note takes the open window", async ({ page }) => {
  await newNote(page, "Eins note\nbody");
  await newNote(page, "Zwei note\nbody");
  await page.evaluate(() => {
    const key = "postapad:settings";
    const cur = JSON.parse(localStorage.getItem(key) ?? "{}") as Record<string, unknown>;
    localStorage.setItem(key, JSON.stringify({ ...cur, noteWindowMode: "reuse" }));
  });
  await page.reload();
  await page.waitForFunction(() => "__postapadTest" in globalThis);
  const w = await detach(page, "Eins");
  await page.getByTestId("note-row").filter({ hasText: "Zwei" }).click({ button: "right" });
  await page.getByTestId("note-menu-window").click();
  await expect(w.getByTestId("win-title")).toHaveText("Zwei note");
  expect(page.context().pages()).toHaveLength(2);
});
