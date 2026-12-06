// Dashboard insights: the edits sparkline column (only with revision history), sidebar counts, the weekly goal card.
import type { Page } from "@playwright/test";
import { expect, stampsOff, test } from "./fixtures";

const content = (page: Page) => page.locator(".editor-host .cm-content");

async function open(page: Page, history: boolean): Promise<void> {
  await stampsOff(page);
  await page.addInitScript((h) => {
    (window as unknown as { __postapadE2E: boolean }).__postapadE2E = true;
    if (!h) return;
    const key = "postapad:settings";
    const cur = JSON.parse(localStorage.getItem(key) ?? "{}") as Record<string, unknown>;
    localStorage.setItem(key, JSON.stringify({ ...cur, revisionHistory: true }));
  }, history);
  await page.goto("/");
  await page.waitForFunction(() => "__postapadTest" in globalThis && "__postapadEditor" in window);
}

async function noteWithText(page: Page, text: string): Promise<void> {
  await page.getByTestId("new-note").click();
  await expect(content(page)).toHaveAttribute("contenteditable", "true");
  await content(page).click();
  await page.keyboard.type(text, { delay: 20 });
  await page.keyboard.press("ControlOrMeta+s");
  await expect(page.getByText("Saved", { exact: true })).toBeVisible();
  await page.evaluate(() => (document.activeElement as HTMLElement | null)?.blur());
}

async function openDashboard(page: Page): Promise<void> {
  await page.getByTestId("open-dashboard").click();
  await expect(page.getByTestId("dashboard")).toBeVisible();
}

test("with revision history on, a row shows its edits sparkline and the Edits sort is enabled", async ({
  page,
}) => {
  await open(page, true);
  await noteWithText(page, "Spark note");
  await page.getByTestId("menu-notes").click();
  await page.getByRole("menuitem", { name: "Note history..." }).click();
  const dialog = page.getByTestId("history-dialog");
  await dialog.getByTestId("history-snapshot").click();
  await expect(dialog.getByTestId("history-message")).toHaveText("Snapshot saved.");
  await dialog.getByTestId("history-close").click();

  await openDashboard(page);
  const cell = page.getByTestId("dash-edits").first();
  await expect(cell.locator("svg.dash-spark")).toBeVisible();
  await expect(cell).toHaveAttribute("data-edits", /^[1-9]\d*$/);
  await expect(cell).toHaveAttribute("aria-label", /edits in the last 7 days/);

  await page.getByTestId("dash-sort").click();
  await page.getByRole("menuitemcheckbox", { name: "Edits" }).click();
  await expect(page.getByTestId("dash-row")).toHaveCount(1);
  // Sidebar badge for All notes.
  await expect(page.getByTestId("dash-nav-all").getByTestId("dash-count")).toHaveText("1");
});

test("with revision history off, the edits column is absent and the sort is disabled", async ({
  page,
}) => {
  await open(page, false);
  await noteWithText(page, "Plain note");
  await openDashboard(page);
  await expect(page.getByTestId("dash-row")).toHaveCount(1);
  await expect(page.getByTestId("dash-edits")).toHaveCount(0);
  await expect(page.getByRole("columnheader", { name: "Edits" })).toHaveCount(0);
  await page.getByTestId("dash-sort").click();
  await expect(page.getByRole("menuitemcheckbox", { name: "Edits" })).toBeDisabled();
});

test("the weekly goal is set from the sidebar, shows progress and can be removed", async ({
  page,
}) => {
  await open(page, false);
  await noteWithText(page, "Goal note");
  await openDashboard(page);
  await expect(page.getByTestId("dash-goal")).toHaveCount(0);
  await page.getByTestId("dash-goal-set").click();
  const field = page.getByTestId("dash-goal-field");
  await field.fill("0");
  await field.press("Enter"); // invalid: stays open
  await expect(field).toBeVisible();
  await field.fill("4");
  await field.press("Enter");
  await expect(page.getByTestId("dash-goal")).toBeVisible();
  await expect(page.getByTestId("dash-goal-value")).toHaveText("1 / 4");
  const bar = page.getByRole("progressbar");
  await expect(bar).toHaveAttribute("aria-valuemax", "4");
  await expect(bar).toHaveAttribute("aria-valuenow", "1");
  await expect(page.getByTestId("dash-goal")).toContainText("25% of this week's goal");
  await page.getByTestId("dash-goal-clear").click();
  await expect(page.getByTestId("dash-goal")).toHaveCount(0);
  await expect(page.getByTestId("dash-goal-set")).toBeVisible();
});
