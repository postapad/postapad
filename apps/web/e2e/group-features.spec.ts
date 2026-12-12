// Group tree extras: collapse/expand all, a new note from a group's menu, the order of notes inside a group, pinned
// groups, low-attention notes, the sort control (buttons or dropdown) and the created date of ungrouped notes.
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
};

const groupPaths = (page: Page) =>
  page
    .getByTestId("group-row")
    .evaluateAll((els) => els.map((e) => (e as HTMLElement).dataset.path));
const noteTitles = (page: Page) =>
  page.getByTestId("group-note").evaluateAll((els) => els.map((e) => e.textContent?.trim()));

test("collapse all and expand all, remembered", async ({ page }) => {
  await seed(page, [
    ["alpha", "One"],
    ["alpha/inner", "Two"],
    ["beta", "Three"],
  ]);
  const rows = page.getByTestId("group-row");
  await expect(rows).toHaveCount(2); // the groups are read
  await page.getByTestId("group-expand-all").click();
  await expect(rows).toHaveCount(3);
  await page.getByTestId("group-collapse-all").click();
  await expect(rows).toHaveCount(2);
  await page.getByTestId("group-expand-all").click();
  await expect(rows).toHaveCount(3);
  await page.reload();
  await expect(rows).toHaveCount(3);
  await page.getByTestId("group-collapse-all").click();
  await page.reload();
  await expect(rows).toHaveCount(2);
});

test("the group menu creates a note in the group and opens it", async ({ page }) => {
  await seed(page, [["alpha", "One"]]);
  await page.getByTestId("group-row").first().click({ button: "right" });
  await page.getByTestId("group-new-note").click();
  await page.getByTestId("group-row").first().click(); // expand
  await expect(page.getByTestId("group-count")).toHaveText("2");
  await expect(page.getByTestId("group-note")).toHaveCount(2);
  await expect(page.locator(".cm-content").first()).toBeVisible();
});

test("notes inside a group follow the sort, and a drag sets a manual order", async ({ page }) => {
  await seed(page, [
    ["g", "Banana"],
    ["g", "Cherry"],
    ["g", "Apple"],
  ]);
  await page.getByTestId("group-row").first().click();
  await expect.poll(() => noteTitles(page)).toEqual(["Apple", "Banana", "Cherry"]);
  await page.getByTestId("group-sort-title").click(); // pressing the active one flips it
  await expect.poll(() => noteTitles(page)).toEqual(["Cherry", "Banana", "Apple"]);
  await page.getByTestId("group-sort-manual").click();
  const notes = page.getByTestId("group-note");
  await expect.poll(() => noteTitles(page)).toEqual(["Apple", "Banana", "Cherry"]);
  await dragTo(notes.nth(2), notes.nth(0)); // Cherry before Apple
  await expect.poll(() => noteTitles(page)).toEqual(["Cherry", "Apple", "Banana"]);
  const stored = await page.evaluate(() => localStorage.getItem("postapad:settings"));
  expect(stored).toContain('"groupNoteSort":"manual"');
  await page.reload();
  await expect(page.getByTestId("group-sort-manual")).toHaveAttribute("aria-pressed", "true");
});

test("a pinned group goes to the top, the higher number first", async ({ page }) => {
  await seed(page, [
    ["a", "x"],
    ["b", "y"],
    ["c", "z"],
  ]);
  const pin = async (path: string, n: string) => {
    await page.locator(`[data-testid="group-row"][data-path="${path}"]`).click({ button: "right" });
    await page.getByTestId("group-pin").click();
    await page.getByTestId("group-pin-input").fill(n);
    await page.getByTestId("group-pin-dialog-confirm").click();
  };
  await pin("b", "100");
  await expect.poll(() => groupPaths(page)).toEqual(["b", "a", "c"]);
  await pin("c", "900");
  await expect.poll(() => groupPaths(page)).toEqual(["c", "b", "a"]);
  await expect(page.getByTestId("group-pin-mark")).toHaveCount(2);
  await page.locator('[data-testid="group-row"][data-path="c"]').click({ button: "right" });
  await page.getByTestId("group-unpin").click();
  await expect.poll(() => groupPaths(page)).toEqual(["b", "a", "c"]);
});

test("a low-attention note folds behind a more row", async ({ page }) => {
  await seed(page, [
    ["g", "Alpha"],
    ["g", "Beta"],
  ]);
  await page.getByTestId("group-row").first().click();
  await page.getByTestId("group-note").filter({ hasText: "Beta" }).click({ button: "right" });
  await page.getByTestId("note-menu-low").click();
  await expect.poll(() => noteTitles(page)).toEqual(["Alpha"]);
  const more = page.getByTestId("group-more-row");
  await expect(more).toContainText("1");
  await more.click();
  await expect.poll(() => noteTitles(page)).toEqual(["Alpha", "Beta"]);
  await expect(page.getByTestId("group-note").nth(1)).toHaveAttribute("data-low", "true");
  await page.reload();
  await expect(page.getByTestId("group-more-row")).toBeVisible(); // remembered, and the group is still open
});

test("the sort control is a button group, and a dropdown when narrow", async ({ page }) => {
  await seed(page, [["g", "One"]]);
  await expect(page.getByTestId("note-sort")).toHaveAttribute("data-mode", "buttons");
  await expect(page.getByTestId("group-sort")).toHaveAttribute("data-mode", "buttons");
  await expect(page.getByTestId("note-sort-title")).toHaveAttribute("title", /Name/);
  // Newest first is the start; pressing the active button flips it.
  await expect(page.getByTestId("note-sort-modified")).toHaveAttribute("data-dir", "desc");
  await page.getByTestId("note-sort-modified").click();
  await expect(page.getByTestId("note-sort-modified")).toHaveAttribute("data-dir", "asc");
  // Big text leaves no room for the buttons.
  await page.evaluate(() => {
    const raw = JSON.parse(localStorage.getItem("postapad:settings") ?? "{}") as object;
    localStorage.setItem("postapad:settings", JSON.stringify({ ...raw, fontScale: 2 }));
  });
  await page.reload();
  await expect(page.getByTestId("note-sort")).toHaveAttribute("data-mode", "select");
  await page.getByTestId("note-sort-select").selectOption("title:desc");
  const stored = await page.evaluate(() => localStorage.getItem("postapad:settings"));
  expect(stored).toContain('"noteSort":"title"');
  expect(stored).toContain('"noteSortReverse":true');
});

test("the created date of a note outside any group shows only in the full row", async ({
  page,
}) => {
  await seed(page, [["", "Loose note"]]);
  const created = page.getByTestId("note-created");
  await expect(created).toHaveCount(1);
  await expect(created).toHaveCSS("opacity", "0");
  await page.evaluate(() => {
    const raw = JSON.parse(localStorage.getItem("postapad:settings") ?? "{}") as object;
    localStorage.setItem("postapad:settings", JSON.stringify({ ...raw, noteRowMode: "full" }));
  });
  await page.reload();
  await expect(page.getByTestId("note-created")).toHaveCSS("opacity", "1");
});
