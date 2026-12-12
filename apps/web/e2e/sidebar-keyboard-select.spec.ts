// Picking several notes from the keyboard alone: Shift+Up/Down extends the selection, Ctrl/Cmd+Space toggles the
// focused row, Escape clears it. In the note list, in the group tree and in the two-pane note lists.
import type { Page } from "@playwright/test";
import { expect, test } from "./fixtures";

declare global {
  interface Window {
    __postapadTest: { createInGroup(group: string, title: string): Promise<string> };
  }
}

async function seed(page: Page, notes: [string, string][], settings: object = {}): Promise<void> {
  await page.addInitScript(
    (v) => {
      if (!sessionStorage.getItem("seeded")) {
        localStorage.setItem("postapad:settings", JSON.stringify(v));
        sessionStorage.setItem("seeded", "1");
      }
    },
    { theme: "light", ...settings },
  );
  await page.goto("/");
  await page.waitForFunction(() => "__postapadTest" in globalThis);
  await page.evaluate(async (list) => {
    for (const [g, title] of list) await window.__postapadTest.createInGroup(g, title);
  }, notes);
  await expect(page.getByTestId("sidebar")).toBeVisible();
}

const picked = (page: Page, sel: string) =>
  page
    .locator(`${sel}[data-multi="true"]`)
    .evaluateAll((els) => els.map((e) => e.textContent?.trim() ?? "").sort());

test("note list: Shift+Down/Up extends, Ctrl+Space toggles, Escape clears", async ({ page }) => {
  await seed(page, [
    ["", "Aa"],
    ["", "Bb"],
    ["", "Cc"],
    ["", "Dd"],
  ]);
  const rows = page.getByTestId("note-list").getByTestId("note-row");
  await expect(rows).toHaveCount(4);
  const first = rows.first().locator(".note-open");
  await first.focus();
  const titles = await rows.locator(".note-title").allTextContents();
  await page.keyboard.press("Shift+ArrowDown");
  await page.keyboard.press("Shift+ArrowDown");
  await expect(page.locator('.note-row[data-multi="true"]')).toHaveCount(3);
  await page.keyboard.press("Shift+ArrowUp");
  await expect(page.locator('.note-row[data-multi="true"]')).toHaveCount(2);
  await expect(rows.nth(0)).toHaveAttribute("data-multi", "true");
  await expect(rows.nth(1)).toHaveAttribute("data-multi", "true");
  // The focus moved with the selection; nothing was opened by it.
  await expect(rows.nth(1).locator(".note-open")).toBeFocused();
  await expect(page.locator('.note-row[data-selected="true"]')).toHaveCount(0);
  await page.keyboard.press("Escape");
  await expect(page.locator('.note-row[data-multi="true"]')).toHaveCount(0);

  await page.keyboard.press("ArrowDown"); // row 3 (plain arrows do not pick)
  await page.keyboard.press("ControlOrMeta+Space");
  await expect(rows.nth(2)).toHaveAttribute("data-multi", "true");
  await page.keyboard.press("ArrowDown");
  await page.keyboard.press("ControlOrMeta+Space");
  await expect(page.locator('.note-row[data-multi="true"]')).toHaveCount(2);
  await page.keyboard.press("ControlOrMeta+Space"); // toggles off again
  await expect(page.locator('.note-row[data-multi="true"]')).toHaveCount(1);
  expect(titles.length).toBe(4);
  await expect(page.locator('.note-row[data-selected="true"]')).toHaveCount(0);
});

test("group tree: the same keys pick notes", async ({ page }) => {
  await seed(page, [
    ["g", "Aa"],
    ["g", "Bb"],
    ["g", "Cc"],
  ]);
  const group = page.locator('[data-testid="group-row"][data-path="g"]');
  await group.click(); // opens the group
  const notes = page.getByTestId("group-note");
  await expect(notes).toHaveCount(3);
  await notes.first().focus();
  await page.keyboard.press("Shift+ArrowDown");
  await page.keyboard.press("Shift+ArrowDown");
  expect(await picked(page, '[data-testid="group-note"]')).toEqual(["Aa", "Bb", "Cc"]);
  await page.keyboard.press("Shift+ArrowUp");
  await expect(page.locator('[data-testid="group-note"][data-multi="true"]')).toHaveCount(2);
  await page.keyboard.press("Escape");
  await expect(page.locator('[data-testid="group-note"][data-multi="true"]')).toHaveCount(0);
  await page.keyboard.press("ControlOrMeta+Space");
  await expect(page.locator('[data-testid="group-note"][data-multi="true"]')).toHaveCount(1);
  await page.keyboard.press("ArrowUp");
  await page.keyboard.press("ControlOrMeta+Space");
  await expect(page.locator('[data-testid="group-note"][data-multi="true"]')).toHaveCount(2);
});

test("two-pane lists: the keys work in both panes", async ({ page }) => {
  await page.setViewportSize({ width: 1400, height: 800 });
  await seed(
    page,
    [
      ["", "Aa"],
      ["", "Bb"],
      ["", "Cc"],
    ],
    { sidebarWidth: 700 },
  );
  await expect(page.getByTestId("dual-panes")).toBeVisible();
  for (const side of ["pane-left", "pane-right"] as const) {
    const rows = page.getByTestId(side).getByTestId("note-row");
    if ((await rows.count()) < 2) continue;
    await rows.first().locator(".note-open").focus();
    await page.keyboard.press("Shift+ArrowDown");
    await expect(page.locator('.note-row[data-multi="true"]')).not.toHaveCount(0);
    await page.keyboard.press("Escape");
    await expect(page.locator('.note-row[data-multi="true"]')).toHaveCount(0);
    // The open note (if any) joins the first pick, as with Ctrl+click.
    await page.keyboard.press("ControlOrMeta+Space");
    const marked = page.getByTestId(side).locator('.note-row[data-multi="true"]'); // the panes may list the same note
    await expect(marked).not.toHaveCount(0);
    const n = await marked.count();
    await page.keyboard.press("ControlOrMeta+Space");
    await expect(marked).toHaveCount(n - 1);
    await page.keyboard.press("Escape");
    await expect(marked).toHaveCount(0);
  }
});
