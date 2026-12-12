// Sidebar interactions: single click vs double click, the note menu at the pointer, picking several notes,
// dropping on a group's whole block, searching inside a group, and the flat list.
import type { Page } from "@playwright/test";
import { expect, test } from "./fixtures";
import { dragTo } from "./drag";

declare global {
  interface Window {
    __postapadTest: { createInGroup(group: string, title: string): Promise<string> };
  }
}

const seed = async (page: Page, notes: [string, string][]) => {
  await page.goto("/");
  await page.waitForFunction(() => "__postapadTest" in globalThis);
  await page.evaluate(async (list) => {
    for (const [g, title] of list) await window.__postapadTest.createInGroup(g, title);
  }, notes);
  await expect(page.getByTestId("note-row")).toHaveCount(notes.length);
};

// The first list only: a main window left with just the sidebar (after a note got its own window) is wide enough for two.
const row = (page: Page, title: string) =>
  page.getByTestId("note-list").getByTestId("note-row").filter({ hasText: title });

test("a double click opens the note's own window and leaves the open note alone", async ({
  page,
  context,
}) => {
  await seed(page, [
    ["", "Alpha"],
    ["", "Beta"],
  ]);
  await row(page, "Alpha").locator(".note-open").click();
  await expect(row(page, "Alpha")).toHaveAttribute("data-selected", "true");
  // Record which row is the open one over time: the first click opens Beta, then Alpha is put back.
  await page.evaluate(() => {
    const seen: string[] = [];
    (window as unknown as { __seen: string[] }).__seen = seen;
    const note = () =>
      document.querySelector('.note-row[data-selected="true"] .note-title')?.textContent?.trim() ??
      "";
    new MutationObserver(() => {
      const n = note();
      if (n && seen[seen.length - 1] !== n) seen.push(n);
    }).observe(document.body, {
      subtree: true,
      attributes: true,
      attributeFilter: ["data-selected"],
    });
  });
  const popup = context.waitForEvent("page");
  await row(page, "Beta").locator(".note-open").dblclick();
  const win = await popup;
  await expect
    .poll(() => page.evaluate(() => (window as unknown as { __seen: string[] }).__seen.join(">")))
    .toBe("Beta>Alpha");
  await expect(row(page, "Alpha")).toHaveAttribute("data-selected", "true");
  await expect(row(page, "Beta")).not.toHaveAttribute("data-selected", "true");
  await win.close();
});

test("a single click opens the note", async ({ page }) => {
  await seed(page, [
    ["", "Alpha"],
    ["", "Beta"],
  ]);
  await row(page, "Beta").locator(".note-open").click();
  await expect(row(page, "Beta")).toHaveAttribute("data-selected", "true");
});

test("a double click on a dashboard row closes the dashboard and opens the note", async ({
  page,
}) => {
  await seed(page, [["", "Alpha"]]);
  await page.getByTestId("open-dashboard").click();
  await expect(page.getByTestId("dashboard")).toBeVisible();
  await page.getByTestId("dash-row").filter({ hasText: "Alpha" }).dblclick();
  await expect(page.getByTestId("dashboard")).toHaveCount(0);
  await expect(row(page, "Alpha")).toHaveAttribute("data-selected", "true");
});

test("the note menu opens at the pointer", async ({ page }) => {
  await seed(page, [["", "Alpha"]]);
  const r = row(page, "Alpha");
  const box = (await r.boundingBox())!;
  await r.click({ button: "right", position: { x: 40, y: 8 } });
  const menu = page.getByTestId("note-menu");
  await expect(menu).toBeVisible();
  const m = (await menu.boundingBox())!;
  expect(Math.abs(m.x - (box.x + 40))).toBeLessThan(6);
  expect(Math.abs(m.y - (box.y + 8))).toBeLessThan(6);
});

test("Ctrl+click and Shift+click pick notes, and a drag moves them all", async ({ page }) => {
  await seed(page, [
    ["", "Aa"],
    ["", "Bb"],
    ["", "Cc"],
    ["", "Dd"],
    ["target", "Seed"],
  ]);
  const open = (t: string) => row(page, t).locator(".note-open");
  await open("Aa").click({ modifiers: ["ControlOrMeta"] });
  await open("Cc").click({ modifiers: ["ControlOrMeta"] });
  await expect(page.locator('.note-row[data-multi="true"]')).toHaveCount(2);
  await open("Dd").click({ modifiers: ["Shift"] }); // range from the last one picked (Cc) to Dd
  await expect(page.locator('.note-row[data-multi="true"]')).toHaveCount(2);
  await expect(row(page, "Dd")).toHaveAttribute("data-multi", "true");
  await expect(row(page, "Aa")).not.toHaveAttribute("data-multi", "true");
  await open("Aa").click({ modifiers: ["ControlOrMeta"] });
  await open("Bb").click({ modifiers: ["ControlOrMeta"] });
  await expect(page.locator('.note-row[data-multi="true"]')).toHaveCount(4);
  await dragTo(row(page, "Bb"), page.getByTestId("group-row").filter({ hasText: "target" }));
  await expect(page.getByTestId("group-count")).toHaveText("5");
  await expect(page.locator('.note-row[data-multi="true"]')).toHaveCount(0);
});

test("the note menu moves the picked notes to a group", async ({ page }) => {
  await seed(page, [
    ["", "Aa"],
    ["", "Bb"],
    ["dest", "Seed"],
  ]);
  const open = (t: string) => row(page, t).locator(".note-open");
  await open("Aa").click({ modifiers: ["ControlOrMeta"] });
  await open("Bb").click({ modifiers: ["ControlOrMeta"] });
  await row(page, "Bb").click({ button: "right" });
  await page.getByTestId("note-menu-move").click();
  const dialog = page.getByTestId("move-note-dialog");
  await expect(dialog).toContainText("2");
  await dialog.getByRole("combobox").selectOption("dest");
  await dialog.getByRole("button", { name: /move/i }).last().click();
  await expect(page.getByTestId("group-count")).toHaveText("3");
});

test("the whole block of a group takes a drop and lights up", async ({ page }) => {
  await seed(page, [
    ["g", "InG"],
    ["", "Loose"],
  ]);
  await page.getByTestId("group-row").first().click(); // open the group: its note is listed under the title
  const inG = page.getByTestId("group-note");
  await expect(inG).toHaveCount(1);
  await row(page, "Loose").evaluate((el) => {
    const dt = new DataTransfer();
    dt.setData("application/x-postapad-note", "X");
    const target = document.querySelector('[data-testid="group-note"]')!;
    target.dispatchEvent(
      new DragEvent("dragover", { bubbles: true, cancelable: true, dataTransfer: dt }),
    );
    void el;
  });
  await expect(page.getByTestId("group-row").first()).toHaveAttribute("data-block", "true");
  await expect(inG).toHaveAttribute("data-block", "true");
  await dragTo(row(page, "Loose"), inG);
  await expect(page.getByTestId("group-count")).toHaveText("2");
});

test("searching inside a group says so and can search everything", async ({ page }) => {
  await seed(page, [
    ["g", "Needle in group"],
    ["", "Needle outside"],
  ]);
  await page.getByTestId("group-row").first().dblclick(); // filter by the group
  await page.getByTestId("note-search").fill("Needle");
  await expect(page.getByTestId("search-scope")).toContainText("g");
  await expect(page.getByTestId("note-row")).toHaveCount(1);
  await page.getByTestId("search-all").click();
  await expect(page.getByTestId("search-scope")).toHaveCount(0);
  await expect(page.getByTestId("note-row")).toHaveCount(2);
  await expect(page.getByTestId("note-search")).toHaveValue("Needle");
});

test("the flat list shows grouped notes with their group name", async ({ page }) => {
  await seed(page, [
    ["g", "Inside"],
    ["", "Outside"],
  ]);
  await expect(page.getByTestId("group-list")).toBeVisible();
  await page.getByTestId("flat-toggle").click();
  await expect(page.getByTestId("group-list")).toHaveCount(0);
  await expect(page.getByTestId("note-row")).toHaveCount(2);
  await expect(row(page, "Inside").getByTestId("note-group")).toHaveText(/g/);
  await page.getByTestId("flat-toggle").click();
  await expect(page.getByTestId("group-list")).toBeVisible();
});
