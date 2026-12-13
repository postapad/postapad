// The detached groups window gets what the sidebar tree has: picking several notes (clicks and keys), moving them to
// a group from the note menu, the flat list, the low-attention toggle and the overview menu item. Every change is
// made by the main window (Chromium only: a popup).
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

async function open(page: Page): Promise<Page> {
  await page.goto("/");
  await page.waitForFunction(() => "__postapadTest" in globalThis);
  await page.evaluate(async () => {
    const h = window.__postapadTest;
    await h.createInGroup("src", "Aa");
    await h.createInGroup("src", "Bb");
    await h.createInGroup("src", "Cc");
    await h.createInGroup("dest", "Seed");
    await h.createInGroup("", "Loose");
  });
  await expect(page.getByTestId("group-row")).toHaveCount(2);
  const popup = page.waitForEvent("popup");
  await page.getByTestId("pane-menu-groups").click();
  await page.getByTestId("pane-menu-pane.groups.window").click();
  const w = await popup;
  await expect(w.getByTestId("groups-window")).toHaveAttribute("data-state", "live");
  return w;
}

const note = (w: Page, title: string) =>
  w.getByTestId("group-note").filter({ hasText: new RegExp(`^${title}`) });
const groupCount = (w: Page, path: string) =>
  w.locator(`[data-testid="group-row"][data-path="${path}"] [data-testid="group-count"]`);

test("pick with clicks and keys, move the picked notes from the menu, drag them", async ({
  page,
}) => {
  test.setTimeout(120_000);
  const w = await open(page);
  await w.locator('[data-testid="group-row"][data-path="src"]').click(); // open the group
  await expect(w.getByTestId("group-note")).toHaveCount(3);

  await note(w, "Aa").click({ modifiers: ["ControlOrMeta"] });
  await note(w, "Cc").click({ modifiers: ["ControlOrMeta"] });
  await expect(w.locator('[data-testid="group-note"][data-multi="true"]')).toHaveCount(2);
  // Keyboard: Escape clears, Shift+Down extends from the focused row.
  await w.keyboard.press("Escape");
  await expect(w.locator('[data-testid="group-note"][data-multi="true"]')).toHaveCount(0);
  await note(w, "Aa").focus();
  await w.keyboard.press("Shift+ArrowDown");
  await expect(w.locator('[data-testid="group-note"][data-multi="true"]')).toHaveCount(2);

  // The menu of a picked note moves them all, through the main window.
  await note(w, "Aa").click({ button: "right" });
  await w.getByTestId("note-menu-move").click();
  const dlg = w.getByTestId("move-note-dialog");
  await expect(dlg).toBeVisible();
  await expect(dlg).toContainText("2");
  await dlg.getByRole("combobox").selectOption("dest");
  await dlg.getByRole("button", { name: "Move" }).click();
  await expect(groupCount(w, "dest")).toHaveText("3");
  await expect(groupCount(w, "src")).toHaveText("1");
  await expect(page.getByTestId("note-row")).toHaveCount(5);

  // Dragging one of several picked notes onto a group moves them all.
  await w.locator('[data-testid="group-row"][data-path="dest"]').click();
  await note(w, "Aa").click({ modifiers: ["ControlOrMeta"] });
  await note(w, "Bb").click({ modifiers: ["ControlOrMeta"] });
  await note(w, "Aa").dragTo(w.locator('[data-testid="group-row"][data-path="src"]'));
  await expect(groupCount(w, "src")).toHaveText("3");
  await expect(groupCount(w, "dest")).toHaveText("1");
});

test("flat list, low attention and the overview page", async ({ page }) => {
  test.setTimeout(120_000);
  const w = await open(page);
  // Flat list: every note in one list with its group name; the toggle goes back to the tree.
  await w.getByTestId("groups-flat-toggle").click();
  await expect(w.getByTestId("group-row")).toHaveCount(0);
  await expect(w.getByTestId("group-note")).toHaveCount(5);
  await expect(w.getByTestId("group-note-group").first()).toBeVisible();
  await w.getByTestId("groups-flat-toggle").click();
  await expect(w.getByTestId("group-row")).toHaveCount(2);

  // Low attention: the note folds behind the group's "more" row.
  await w.locator('[data-testid="group-row"][data-path="src"]').click();
  await expect(w.getByTestId("group-note")).toHaveCount(3);
  await note(w, "Bb").click({ button: "right" });
  await w.getByTestId("note-menu-low").click();
  await expect(w.getByTestId("group-note")).toHaveCount(2);
  await expect(w.getByTestId("group-more-row")).toBeVisible();

  // Overview: created by the main window, which then shows it.
  await w.locator('[data-testid="group-row"][data-path="dest"]').click({ button: "right" });
  await expect(w.getByTestId("group-overview")).toContainText("Create");
  await w.getByTestId("group-overview").click();
  await expect(
    page.getByTestId("group-note").or(page.getByTestId("note-row")).first(),
  ).toBeVisible();
  await expect(page.locator('.note-row[data-selected="true"]')).toHaveCount(1);
  await w.locator('[data-testid="group-row"][data-path="dest"]').click({ button: "right" });
  await expect(w.getByTestId("group-overview")).toContainText("Open");
});
