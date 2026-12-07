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
