// The group view in a window of its own (Chromium only): the window shows the main window's tree, filtering and
// opening notes happen in the main window, changes made in the window land in the main window (one writer), the
// window waits while the main window reloads, closing it puts the tree back in the sidebar, and after a restart the
// Reopen bar offers it again at its last place.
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
    const h = window.__postapadTest;
    await h.createInGroup("alpha", "One");
    await h.createInGroup("alpha/inner", "Two");
    await h.createInGroup("beta", "Three");
    await h.createInGroup("", "Loose");
  });
  await expect(page.getByTestId("group-row")).toHaveCount(2);
}

async function detach(page: Page): Promise<Page> {
  const popup = page.waitForEvent("popup");
  await page.getByTestId("pane-menu-groups").click();
  await page.getByTestId("pane-menu-pane.groups.window").click();
  const w = await popup;
  await expect(w.getByTestId("groups-window")).toHaveAttribute("data-state", "live");
  await expect(page.getByTestId("group-list")).toHaveCount(0); // the tree left the sidebar
  await expect(page.getByTestId("groups-in-window")).toBeVisible();
  return w;
}

const paths = (p: Page) =>
  p.getByTestId("group-row").evaluateAll((els) => els.map((e) => (e as HTMLElement).dataset.path));

test("opens in a window; clicks there act in the main window; changes land there", async ({
  page,
}) => {
  test.setTimeout(90_000); // every click in a popup waits for it to be stable, which takes a second or two
  await seed(page);
  const before = await paths(page);
  const w = await detach(page);

  // The window shows the same tree, and it never started a note session of its own (one writer).
  expect(await paths(w)).toEqual(before);
  expect(await w.evaluate(() => "__postapadTest" in globalThis)).toBe(false);
  // Its title bar is a drag region.
  const region = await w
    .getByTestId("win-bar")
    .evaluate(
      (el) =>
        getComputedStyle(el).getPropertyValue("-webkit-app-region") ||
        getComputedStyle(el).getPropertyValue("app-region"),
    );
  expect(region).toBe("drag");

  // A group chosen in the window filters the note list of the main window.
  await w.locator('[data-testid="group-row"][data-path="beta"]').dblclick();
  await expect(page.getByTestId("group-filter")).toBeVisible();
  await expect(page.getByTestId("note-row")).toHaveCount(1);
  await expect(w.locator('[data-testid="group-row"][data-path="beta"]')).toHaveAttribute(
    "data-filtered",
    "true",
  );

  // A note clicked in the window opens in the main window.
  await w.locator('[data-testid="group-row"][data-path="beta"]').click(); // expand
  await w.getByTestId("group-note").filter({ hasText: "Three" }).click();
  await expect(page.getByTestId("note-row").filter({ hasText: "Three" })).toHaveAttribute(
    "data-selected",
    "true",
  );

  // A rename made in the window is made in the main window, and the filter follows it in both.
  await w.locator('[data-testid="group-row"][data-path="beta"]').click({ button: "right" });
  await w.getByTestId("group-rename").click();
  await w.getByTestId("group-name-input").fill("gamma");
  await w.getByTestId("group-name-dialog-confirm").click();
  await expect.poll(() => paths(w)).toEqual(["alpha", "gamma"]);
  await expect(page.getByTestId("group-filter")).toContainText("gamma");
  await expect(page.getByTestId("note-row")).toHaveCount(1);

  // A name that cannot be used is refused by the main window and reported in the window.
  await w.locator('[data-testid="group-row"][data-path="gamma"]').click({ button: "right" });
  await w.getByTestId("group-rename").click();
  await w.getByTestId("group-name-input").fill("alpha");
  await w.getByTestId("group-name-dialog-confirm").click();
  await expect(w.getByTestId("group-name-dialog-error")).toBeVisible();
});

test("the window waits while the main window reloads, then shows the tree again; closing it docks the tree back", async ({
  page,
  context,
}) => {
  await seed(page);
  const before = await paths(page);
  const w = await detach(page);
  const pagesBefore = context.pages().length;

  await page.reload();
  await page.waitForFunction(() => "__postapadTest" in globalThis);
  await expect(w.getByTestId("groups-window")).toHaveAttribute("data-state", "live");
  expect(await paths(w)).toEqual(before);
  await expect(page.getByTestId("group-list")).toHaveCount(0);
  expect(context.pages().length).toBe(pagesBefore); // no second window

  // "Attach back" closes the window; the tree is in the sidebar again and the lock is released.
  const closed = w.waitForEvent("close");
  await w.getByTestId("groups-attach").click();
  await closed;
  await expect(page.getByTestId("group-list")).toBeVisible();
  expect(await paths(page)).toEqual(before);
  await expect(page.getByTestId("reopen-groups-bar")).toHaveCount(0);
  const held = await page.evaluate(async () =>
    ((await navigator.locks.query()).held ?? []).some((l) => l.name?.includes("pane-groups")),
  );
  expect(held).toBe(false);
});

test("after a restart the Reopen bar offers the groups window at its last place; Dismiss forgets it", async ({
  page,
}) => {
  await seed(page);
  // What a quit with the window open leaves behind: the layout says "in a window", the bounds are remembered.
  await page.evaluate(() => {
    const cur = JSON.parse(localStorage.getItem("postapad:settings") ?? "{}") as object;
    localStorage.setItem(
      "postapad:settings",
      JSON.stringify({ ...cur, layout: { windows: ["groups"] } }),
    );
    localStorage.setItem(
      "postapad:pane-window:groups",
      JSON.stringify({ x: 60, y: 70, w: 360, h: 520 }),
    );
  });
  await page.reload();
  await page.waitForFunction(() => "__postapadTest" in globalThis);
  await expect(page.getByTestId("group-list")).toBeVisible(); // no window yet: the tree is in the sidebar
  await expect(page.getByTestId("reopen-groups-bar")).toBeVisible();

  const popup = page.waitForEvent("popup");
  await page.getByTestId("reopen-groups").click();
  const w = await popup;
  await expect(w.getByTestId("groups-window")).toHaveAttribute("data-state", "live");
  await expect(page.getByTestId("reopen-groups-bar")).toHaveCount(0);
  await expect(page.getByTestId("group-list")).toHaveCount(0);
  await w.close();
  await expect(page.getByTestId("group-list")).toBeVisible();

  // Dismiss: nothing is offered next time.
  await page.evaluate(() => {
    const cur = JSON.parse(localStorage.getItem("postapad:settings") ?? "{}") as object;
    localStorage.setItem(
      "postapad:settings",
      JSON.stringify({ ...cur, layout: { windows: ["groups"] } }),
    );
  });
  await page.reload();
  await page.waitForFunction(() => "__postapadTest" in globalThis);
  await page.getByTestId("reopen-groups-dismiss").click();
  await expect(page.getByTestId("reopen-groups-bar")).toHaveCount(0);
  await page.reload();
  await page.waitForFunction(() => "__postapadTest" in globalThis);
  await expect(page.getByTestId("reopen-groups-bar")).toHaveCount(0);
});

test("a narrow window has no detach entry and keeps the tree in the sidebar", async ({ page }) => {
  await page.setViewportSize({ width: 600, height: 800 });
  await seed(page);
  // The groups menu keeps only the tree's own entries there.
  await page.getByTestId("pane-menu-groups").click();
  await expect(page.getByTestId("group-expand-all")).toBeVisible();
  await expect(page.getByTestId("pane-menu-pane.groups.window")).toHaveCount(0);
  await page.keyboard.press("Escape");
  await expect(page.getByTestId("group-list")).toHaveCount(1);
});

test("the window mirrors which groups are open in the sidebar, and opening one there opens it in the main window", async ({
  page,
}) => {
  test.setTimeout(90_000);
  await seed(page);
  const row = (p: Page, path: string) =>
    p.locator(`[data-testid="group-row"][data-path="${path}"]`);
  await row(page, "alpha").click(); // open alpha in the sidebar
  await expect(row(page, "alpha")).toHaveAttribute("aria-expanded", "true");
  const w = await detach(page);
  // The window shows the sidebar's open groups.
  await expect(row(w, "alpha")).toHaveAttribute("aria-expanded", "true");
  await expect(row(w, "alpha/inner")).toBeVisible();
  // Closing alpha and opening beta in the window goes through the main window and comes back as the same state.
  await row(w, "alpha").click();
  await expect(row(w, "alpha")).toHaveAttribute("aria-expanded", "false");
  await row(w, "beta").click();
  await expect(row(w, "beta")).toHaveAttribute("aria-expanded", "true");
  // The main window keeps (and remembers) the state, so the sidebar tree shows it when the tree is back.
  await expect
    .poll(() => page.evaluate(() => localStorage.getItem("postapad:group-expanded")))
    .toBe(JSON.stringify(["beta"]));
  const closed = w.waitForEvent("close");
  await w.getByTestId("groups-attach").click();
  await closed;
  await expect(row(page, "beta")).toHaveAttribute("aria-expanded", "true");
  await expect(row(page, "alpha")).toHaveAttribute("aria-expanded", "false");
});
