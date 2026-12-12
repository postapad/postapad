// The note list as two panes when the sidebar is wide: the width rule (559/560 px), the defaults, the shared
// selection, a sort per pane, F6, the choice of what each pane shows (Settings), and the sidebar's own window.
import type { Page } from "@playwright/test";
import { expect, test } from "./fixtures";
import { openSettingsCategory } from "./support/settings";

declare global {
  interface Window {
    __postapadTest: { createInGroup(group: string, title: string): Promise<string> };
  }
}

const KEY = "postapad:settings";

async function open(
  page: Page,
  settings: Record<string, unknown>,
  notes: [string, string][] = [
    ["work", "Weekly plan"],
    ["", "Shopping ideas"],
    ["work", "Roadmap"],
  ],
): Promise<void> {
  await page.setViewportSize({ width: 1400, height: 800 });
  await page.addInitScript(
    ({ k, v }: { k: string; v: Record<string, unknown> }) => {
      if (!sessionStorage.getItem("seeded")) {
        localStorage.setItem(k, JSON.stringify(v));
        sessionStorage.setItem("seeded", "1");
      }
    },
    { k: KEY, v: { theme: "light", ...settings } },
  );
  await page.goto("/");
  await page.waitForFunction(() => "__postapadTest" in globalThis);
  await page.evaluate(async (list) => {
    for (const [g, title] of list) await window.__postapadTest.createInGroup(g, title);
  }, notes);
  await expect(page.getByTestId("sidebar")).toBeVisible();
}

const right = (p: Page) => p.getByTestId("pane-right");
const left = (p: Page) => p.getByTestId("pane-left");
const rowIn = (pane: ReturnType<typeof right>, title: string) =>
  pane.getByTestId("note-row").filter({ hasText: title });

test("one list at 559 px, two panes at 560 px (attached sidebar)", async ({ page }) => {
  await open(page, { sidebarWidth: 559 });
  await expect(page.getByTestId("note-row")).toHaveCount(3);
  await expect(page.getByTestId("dual-panes")).toHaveCount(0);
  await page.getByTestId("splitter").focus();
  await page.keyboard.press("ArrowRight"); // +16 px: 575
  await expect(page.getByTestId("dual-panes")).toBeVisible();
  await expect(page.getByTestId("dual-panes")).toHaveAttribute("data-layout", "half");
  await page.keyboard.press("End");
  await expect(page.getByTestId("dual-panes")).toHaveAttribute("data-layout", "wide");
});

test("exactly 560 px is already dual", async ({ page }) => {
  await open(page, { sidebarWidth: 560 });
  await expect(page.getByTestId("dual-panes")).toHaveAttribute("data-layout", "half");
});

test("defaults: groups on the left, every note with group and time on the right", async ({
  page,
}) => {
  await open(page, { sidebarWidth: 800 });
  await expect(page.getByTestId("dual-panes")).toHaveAttribute("data-layout", "wide");
  await expect(left(page)).toHaveAttribute("data-kind", "group");
  await expect(right(page)).toHaveAttribute("data-kind", "all");
  await expect(right(page).getByTestId("note-row")).toHaveCount(3);
  const weekly = rowIn(right(page), "Weekly plan");
  await expect(weekly.getByTestId("note-group")).toContainText("work");
  await expect(weekly.getByTestId("note-modified")).toBeVisible();
  await expect(rowIn(right(page), "Shopping ideas").getByTestId("note-group")).toContainText(
    "No group",
  );
  // The left pane's group picker limits its list; the right pane keeps every note.
  await left(page).getByTestId("group-row").filter({ hasText: "work" }).click();
  await expect(left(page).getByTestId("note-list").getByTestId("note-row")).toHaveCount(2);
  await expect(right(page).getByTestId("note-row")).toHaveCount(3);
  // The panes split the width as the layout says: left 38% clamped to 240-340 px.
  const w = await left(page).evaluate((el) => el.getBoundingClientRect().width);
  expect(w).toBeGreaterThanOrEqual(239);
  expect(w).toBeLessThanOrEqual(341);
});

test("a note picked in either pane opens and is highlighted in both", async ({ page }) => {
  await open(page, { sidebarWidth: 800 });
  await rowIn(right(page), "Roadmap").locator(".note-open").click();
  await expect(rowIn(right(page), "Roadmap")).toHaveAttribute("data-selected", "true");
  await left(page).getByTestId("group-row").filter({ hasText: "work" }).click();
  await expect(rowIn(left(page), "Roadmap")).toHaveAttribute("data-selected", "true");
  await rowIn(left(page), "Weekly plan").locator(".note-open").click();
  await expect(rowIn(right(page), "Weekly plan")).toHaveAttribute("data-selected", "true");
  await expect(rowIn(left(page), "Weekly plan")).toHaveAttribute("data-selected", "true");
});

test("each pane sorts on its own and remembers it", async ({ page }) => {
  await open(page, { sidebarWidth: 800, noteSort: "modified" });
  const titles = (pane: ReturnType<typeof right>) => pane.locator(".note-title").allTextContents();
  await right(page).getByTestId("note-sort-right-title").click();
  await expect(right(page).getByTestId("note-sort-right-title")).toHaveAttribute(
    "aria-pressed",
    "true",
  );
  expect((await titles(right(page))).map((s) => s.trim())).toEqual([
    "Roadmap",
    "Shopping ideas",
    "Weekly plan",
  ]);
  await expect(left(page).getByTestId("note-sort-modified")).toHaveAttribute(
    "aria-pressed",
    "true",
  );
  await page.reload();
  await expect(right(page).getByTestId("note-sort-right-title")).toHaveAttribute(
    "aria-pressed",
    "true",
  );
});

test("F6 moves the focus between the panes; panes are named", async ({ page }) => {
  await open(page, { sidebarWidth: 800 });
  await expect(left(page)).toHaveAccessibleName("Groups");
  await expect(right(page)).toHaveAccessibleName("All notes");
  await rowIn(right(page), "Roadmap").locator(".note-open").focus();
  await page.keyboard.press("F6");
  await expect(left(page).locator(":focus")).toHaveCount(1);
  await page.keyboard.press("F6");
  await expect(right(page).locator(":focus")).toHaveCount(1);
});

test("Settings choose what each pane shows and the facts under a note, live", async ({ page }) => {
  await open(page, { sidebarWidth: 800 });
  await page.keyboard.press("Control+Shift+P");
  await page.getByRole("dialog").getByRole("combobox").fill("settings");
  await page.keyboard.press("Enter");
  const dialog = page.getByTestId("settings-dialog");
  await expect(dialog).toBeVisible();
  await openSettingsCategory(page, "lists");
  await dialog.getByTestId("settings-pane-right").selectOption("recent");
  await expect(right(page)).toHaveAttribute("data-kind", "recent");
  await dialog.getByTestId("settings-pane-left").selectOption("all");
  await expect(left(page)).toHaveAttribute("data-kind", "all");
  await dialog.getByTestId("settings-field-created").check();
  await dialog.getByTestId("settings-field-group").uncheck();
  await expect(rowIn(right(page), "Roadmap").getByTestId("note-created-field")).toBeVisible();
  await expect(rowIn(right(page), "Roadmap").getByTestId("note-group")).toHaveCount(0);
  await dialog.getByTestId("settings-list-dual").selectOption("off");
  await expect(page.getByTestId("dual-panes")).toHaveCount(0);
  await page.keyboard.press("Escape");
  const stored = await page.evaluate((k) => JSON.parse(localStorage.getItem(k) ?? "{}"), KEY);
  expect(stored).toMatchObject({
    noteListPanes: { left: "all", right: "recent" },
    noteListFields: ["modified", "created"],
    noteListDual: "off",
  });
});

test("the sidebar's own window follows the same breakpoints", async ({ page }) => {
  test.skip(test.info().project.name !== "chromium", "Chromium only");
  test.setTimeout(90_000);
  await open(page, { sidebarWidth: 260 });
  const popup = page.waitForEvent("popup");
  await page.getByTestId("sidebar-detach").click();
  const w = await popup;
  await expect(w.getByTestId("sidebar-window")).toHaveAttribute("data-state", "live");
  await w.setViewportSize({ width: 559, height: 700 });
  await expect(w.getByTestId("note-row")).toHaveCount(3);
  await expect(w.getByTestId("dual-panes")).toHaveCount(0);
  await w.setViewportSize({ width: 560, height: 700 });
  await expect(w.getByTestId("dual-panes")).toHaveAttribute("data-layout", "half");
  await expect(w.getByTestId("pane-right").getByTestId("note-row")).toHaveCount(3);
  await w.setViewportSize({ width: 800, height: 700 });
  await expect(w.getByTestId("dual-panes")).toHaveAttribute("data-layout", "wide");
  await w.close();
});
