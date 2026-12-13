// A group's overview page: "Create overview page" in the group's menu makes a note named after the group, opens it
// and lists the group's other notes under it; the note's menu stops using it as the overview.
import type { Page } from "@playwright/test";
import { expect, test } from "./fixtures";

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
};

test("create the overview of a group, then stop using the note as one", async ({ page }) => {
  await seed(page, [
    ["work", "Alpha"],
    ["work", "Beta"],
    ["other", "Elsewhere"],
  ]);
  const row = page.locator('[data-testid="group-row"][data-path="work"]');
  await expect(row).toBeVisible();
  await row.click({ button: "right" });
  await expect(page.getByTestId("group-overview")).toHaveText("Create overview page");
  await page.getByTestId("group-overview").click();

  // The overview note is open, with the group's other notes under it.
  const panel = page.getByTestId("group-notes");
  await expect(panel).toBeVisible();
  await expect(page.getByTestId("group-notes-count")).toHaveText("2");
  await expect(page.getByTestId("group-notes-row")).toHaveCount(2);
  await expect(page.getByTestId("group-notes-row").filter({ hasText: "Alpha" })).toHaveCount(1);
  await expect(page.getByTestId("group-notes-row").filter({ hasText: "Elsewhere" })).toHaveCount(0);

  // The menu now opens it instead of creating another.
  await row.click({ button: "right" });
  await expect(page.getByTestId("group-overview")).toHaveText("Open overview page");
  await page.keyboard.press("Escape");

  // Clicking a listed note opens it, and the panel goes away (it is not an overview).
  await page.getByTestId("group-notes-row").filter({ hasText: "Alpha" }).click();
  await expect(panel).toHaveCount(0);

  // Open the overview again and stop using it as one from its note menu.
  await row.click({ button: "right" });
  await page.getByTestId("group-overview").click();
  await expect(panel).toBeVisible();
  await row.click(); // expand the group to reach the note
  const own = page.getByTestId("group-note").filter({ hasText: "work" });
  await own.click({ button: "right" });
  await expect(page.getByTestId("note-menu-overview")).toHaveText(
    "Stop using note as group overview",
  );
  await page.getByTestId("note-menu-overview").click();
  await expect(panel).toHaveCount(0);
  await row.click({ button: "right" });
  await expect(page.getByTestId("group-overview")).toHaveText("Create overview page");
});

test("the group shows an overview icon, its name opens the overview, and the list sorts and shows fields", async ({
  page,
}) => {
  await seed(page, [
    ["work", "Alpha"],
    ["work", "Beta"],
  ]);
  const row = page.locator('[data-testid="group-row"][data-path="work"]');
  await expect(row.getByTestId("group-overview-icon")).toHaveCount(0);
  await row.click({ button: "right" });
  await page.getByTestId("group-overview").click();
  await expect(row.getByTestId("group-overview-icon")).toHaveCount(1);
  // Another note opens, then the group name brings the overview back.
  await page.getByTestId("group-notes-row").first().click();
  await expect(page.getByTestId("group-notes")).toHaveCount(0);
  await row.locator(".group-label").click();
  await expect(page.getByTestId("group-notes")).toBeVisible();
  // Sort by name, both directions.
  const names = () =>
    page.getByTestId("group-notes-row").locator(".group-notes-name").allTextContents();
  await page.getByTestId("group-notes-sort-button").click();
  await page.getByTestId("group-notes-sort-title-asc").click();
  await expect.poll(names).toEqual(["Alpha", "Beta"]);
  await page.getByTestId("group-notes-sort-button").click();
  await page.getByTestId("group-notes-sort-title-desc").click();
  await expect.poll(names).toEqual(["Beta", "Alpha"]);
  await expect(
    page.getByTestId("group-notes-row").first().getByTestId("note-modified"),
  ).toBeVisible();
});

test("the overview is listed first in its group, unless the setting is off", async ({ page }) => {
  await seed(page, [
    ["work", "Alpha"],
    ["work", "Zeta"],
  ]);
  const row = page.locator('[data-testid="group-row"][data-path="work"]');
  await row.click({ button: "right" });
  await page.getByTestId("group-overview").click();
  await page.getByTestId("group-notes-row").first().click();
  await row.locator(".twisty, .group-twisty").click();
  const first = () => page.getByTestId("group-note").first().innerText();
  await expect.poll(first).toContain("work");
});
