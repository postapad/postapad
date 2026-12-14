// Movable panes (Chromium): the group tree and the detail panels can go to the left, right or bottom from the Panes
// menu; the default layout is today's shell; the choice survives a reload; a narrow window ignores it; a dragged line
// between stacked panels remembers the height.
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
    await window.__postapadTest.createInGroup("alpha", "One");
    await window.__postapadTest.createInGroup("", "Loose");
  });
  await expect(page.getByTestId("group-row")).toHaveCount(1);
}

async function pick(page: Page, cmd: string): Promise<void> {
  await page.getByTestId("menu-panes").click();
  await page.getByTestId(`cmd-${cmd}`).click();
}

test("by default the tree is in the sidebar; Panes menu moves it right, bottom and back", async ({
  page,
}) => {
  await seed(page);
  const inSidebar = page.getByTestId("sidebar").getByTestId("group-list");
  await expect(inSidebar).toBeVisible();
  await expect(page.getByTestId("right-dock").getByTestId("group-list")).toHaveCount(0);

  await pick(page, "pane.groups.right");
  await expect(page.getByTestId("right-dock").getByTestId("group-list")).toBeVisible();
  await expect(inSidebar).toHaveCount(0);
  await expect(page.getByTestId("note-row")).toHaveCount(2); // the note list stays in the sidebar

  await pick(page, "pane.groups.bottom");
  await expect(page.getByTestId("bottom-dock").getByTestId("group-list")).toBeVisible();
  await expect(page.getByTestId("right-dock").getByTestId("group-list")).toHaveCount(0);

  // It still works there, and the choice survives a reload.
  await page.reload();
  await page.waitForFunction(() => "__postapadTest" in globalThis);
  await expect(page.getByTestId("bottom-dock").getByTestId("group-list")).toBeVisible();
  await page.getByTestId("bottom-dock").getByTestId("group-row").click({ button: "right" });
  await page.getByTestId("group-show-notes").click();
  await expect(page.getByTestId("group-filter")).toBeVisible();

  await pick(page, "pane.reset");
  await expect(inSidebar).toBeVisible();
  await expect(page.getByTestId("bottom-dock").getByTestId("group-list")).toHaveCount(0);
});

test("a detail panel goes to the left side and to the bottom", async ({ page }) => {
  await seed(page);
  await page.getByTestId("menu-view").click();
  await page.getByTestId("cmd-view.outline").click();
  await expect(page.getByTestId("right-dock").getByTestId("outline-panel")).toBeVisible();
  await pick(page, "pane.outline.left");
  await expect(page.getByTestId("sidebar").getByTestId("outline-panel")).toBeVisible();
  await pick(page, "pane.outline.bottom");
  await expect(page.getByTestId("bottom-dock").getByTestId("outline-panel")).toBeVisible();
  await expect(page.getByTestId("sidebar").getByTestId("outline-panel")).toHaveCount(0);
});

test("a narrow window ignores the placements", async ({ page }) => {
  await page.setViewportSize({ width: 600, height: 800 });
  await seed(page);
  await page.evaluate(() => {
    const cur = JSON.parse(localStorage.getItem("postapad:settings") ?? "{}") as object;
    localStorage.setItem(
      "postapad:settings",
      JSON.stringify({ ...cur, layout: { slots: { right: ["groups"] } } }),
    );
  });
  await page.reload();
  await page.waitForFunction(() => "__postapadTest" in globalThis);
  await expect(page.getByTestId("group-list")).toHaveCount(1);
  await expect(page.getByTestId("right-dock").getByTestId("group-list")).toHaveCount(0);
});

test("dragging the line between two stacked panels keeps the height", async ({ page }) => {
  await seed(page);
  await pick(page, "pane.groups.right"); // the tree goes under the panels already in the dock
  await page.getByTestId("menu-view").click();
  await page.getByTestId("cmd-view.outline").click();
  const groups = page.getByTestId("dock-groups");
  const outline = page.getByTestId("outline-panel");
  await expect(outline).toBeVisible();
  await expect(groups).toBeVisible();
  const line = (await groups.boundingBox())!.y; // the line between Outline and the tree
  const h0 = (await outline.boundingBox())!.height;
  const x = (await groups.boundingBox())!.x + 40;
  await page.mouse.move(x, line + 1);
  await page.mouse.down();
  await page.mouse.move(x, line - 59, { steps: 4 });
  await page.mouse.up();
  await expect.poll(async () => (await outline.boundingBox())!.height).toBeLessThan(h0 - 30);
  const saved = await page.evaluate(
    () =>
      (
        JSON.parse(localStorage.getItem("postapad:settings") ?? "{}") as {
          layout?: { sizes?: Record<string, number> };
        }
      ).layout?.sizes?.outline,
  );
  expect(saved).toBeGreaterThanOrEqual(80);
  // A double click on the line gives the pane its natural share again.
  await page.mouse.dblclick(x, (await groups.boundingBox())!.y + 1);
  await expect.poll(async () => (await outline.boundingBox())!.height).toBeGreaterThan(h0 - 30);
});

async function openOutline(page: Page): Promise<void> {
  await page.getByTestId("menu-view").click();
  await page.getByTestId("cmd-view.outline").click();
  await expect(page.getByTestId("outline-panel")).toBeVisible();
}

const savedLayout = (page: Page) =>
  page.evaluate(
    () =>
      (
        JSON.parse(localStorage.getItem("postapad:settings") ?? "{}") as {
          layout?: { slots?: Record<string, string[]>; sizes?: Record<string, number> };
        }
      ).layout,
  );

test("a pane's header menu moves it, reorders it and closes it", async ({ page }) => {
  await seed(page);
  await openOutline(page);
  const dock = page.getByTestId("right-dock");
  // Move down: Outline swaps places with Backlinks.
  await page.getByTestId("pane-menu-outline").click();
  await expect(page.getByTestId("pane-menu-list-outline")).toBeVisible();
  await page.getByTestId("pane-menu-pane.outline.down").click();
  await expect
    .poll(async () => (await savedLayout(page))?.slots?.right)
    .toEqual(["properties", "backlinks", "outline"]);
  // The menu is keyboard operable: Escape closes it and gives the focus back to its button.
  await page.getByTestId("pane-menu-outline").click();
  await expect(page.getByTestId("pane-menu-list-outline")).toBeVisible();
  // The menu bar's own F10 handler stays out of it: the focus is in the pane menu, not on a top-level menu.
  await expect(page.locator('[role="menuitem"][data-top]:focus')).toHaveCount(0);
  await expect(page.getByTestId("pane-menu-list-outline").locator(":focus")).toHaveCount(1);
  await page.keyboard.press("Escape");
  await expect(page.getByTestId("pane-menu-list-outline")).toHaveCount(0);
  await expect(page.getByTestId("pane-menu-outline")).toBeFocused();
  // Move to the bottom, then close.
  await page.getByTestId("pane-menu-outline").click();
  await page.getByTestId("pane-menu-pane.outline.bottom").click();
  await expect(page.getByTestId("bottom-dock").getByTestId("outline-panel")).toBeVisible();
  await expect(dock.getByTestId("outline-panel")).toHaveCount(0);
  await page.getByTestId("pane-menu-outline").click();
  await page.getByTestId("pane-menu-pane.outline.close").click();
  await expect(page.getByTestId("outline-panel")).toHaveCount(0);
});

test("a pane's menu opens from the keyboard with Shift+F10 and on a right-click", async ({
  page,
}) => {
  await seed(page);
  await openOutline(page);
  await page.getByTestId("pane-menu-outline").focus();
  await page.keyboard.press("Shift+F10");
  await expect(page.getByTestId("pane-menu-list-outline")).toBeVisible();
  await page.keyboard.press("Escape");
  await expect(page.getByTestId("pane-menu-list-outline")).toHaveCount(0);
  await expect(page.getByTestId("pane-menu-outline")).toBeFocused();
  await page.getByTestId("pane-menu-outline").click({ button: "right" });
  await expect(page.getByTestId("pane-menu-list-outline")).toBeVisible();
});

test("a pane can be moved up and down among the panes of its slot", async ({ page }) => {
  await seed(page);
  await pick(page, "pane.groups.right");
  await openOutline(page);
  const order = () =>
    page
      .getByTestId("right-dock")
      .locator("> *")
      .evaluateAll((els) =>
        els.map((e) => (e as HTMLElement).dataset.testid).filter((t) => t !== undefined),
      );
  await expect.poll(order).toContain("dock-groups");
  const before = await order();
  expect(before.indexOf("dock-groups")).toBe(before.indexOf("outline-panel") + 1);
  // The tree sits after Properties, Outline and Backlinks (the ones not shown take a place too): up twice passes Outline.
  for (let i = 0; i < 2; i++) {
    await page.getByTestId("pane-menu-groups").click();
    await page.getByTestId("pane-menu-pane.groups.up").click();
  }
  await expect.poll(order).toEqual(["dock-groups", "outline-panel"]);
});

test("the groups pane menu opens the groups in a window of their own", async ({ page }) => {
  await seed(page);
  const popup = page.waitForEvent("popup");
  await page.getByTestId("pane-menu-groups").click();
  await page.getByTestId("pane-menu-pane.groups.window").click();
  const w = await popup;
  await expect(w.getByTestId("groups-window")).toHaveAttribute("data-state", "live");
  await expect(page.getByTestId("groups-in-window")).toBeVisible();
});

test("the line between two stacked panes is a separator that the arrow keys resize", async ({
  page,
}) => {
  await seed(page);
  await pick(page, "pane.groups.right");
  await openOutline(page);
  const sep = page.getByTestId("pane-sep-outline");
  await expect(sep).toHaveAttribute("role", "separator");
  await expect(sep).toHaveAttribute("aria-orientation", "horizontal");
  await sep.focus();
  const outline = page.getByTestId("outline-panel");
  const v0 = Number(await sep.getAttribute("aria-valuenow"));
  expect(v0).toBeGreaterThan(80);
  await page.keyboard.press("ArrowUp");
  await expect(sep).toHaveAttribute("aria-valuenow", String(v0 - 16));
  await expect.poll(async () => (await outline.boundingBox())!.height).toBeCloseTo(v0 - 16, -1);
  await expect.poll(async () => (await savedLayout(page))?.sizes?.outline).toBe(v0 - 16);
  await expect(sep).toBeFocused(); // still the same control after the layout changed
  await page.keyboard.press("ArrowDown");
  await page.keyboard.press("ArrowDown");
  await expect(sep).toHaveAttribute("aria-valuenow", String(v0 + 16));
  await page.keyboard.press("Home");
  await expect(sep).toHaveAttribute("aria-valuenow", "80");
  // Enter gives the pane its natural share again.
  await page.keyboard.press("Enter");
  await expect.poll(async () => (await savedLayout(page))?.sizes?.outline).toBeUndefined();
});
