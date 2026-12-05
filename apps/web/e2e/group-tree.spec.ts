// The group tree: create, rename, move (dialog, drag and drop), delete, keyboard, and remembered expansion.
import { expect, test } from "./fixtures";

declare global {
  interface Window {
    __postapadTest: { createInGroup(group: string, title: string): Promise<string> };
  }
}

const seed = async (page: import("@playwright/test").Page) => {
  await page.goto("/");
  await page.waitForFunction(() => "__postapadTest" in globalThis);
  await page.evaluate(async () => {
    const h = window.__postapadTest;
    await h.createInGroup("alpha", "One");
    await h.createInGroup("alpha/inner", "Two");
    await h.createInGroup("beta", "Three");
    await h.createInGroup("", "Loose");
  });
};

const paths = (page: import("@playwright/test").Page) =>
  page
    .getByTestId("group-row")
    .evaluateAll((els) => els.map((e) => (e as HTMLElement).dataset.path));

test("keyboard: arrows, Home/End, typeahead, expand and collapse", async ({ page }) => {
  await seed(page);
  const rows = page.getByTestId("group-row");
  await expect(rows).toHaveCount(2);
  await expect(page.getByRole("tree")).toBeVisible();
  await expect(rows.nth(0)).toHaveAttribute("aria-expanded", "false");
  await expect(rows.nth(1)).toHaveAttribute("aria-expanded", "false"); // beta holds a note
  await expect(rows.nth(0)).toHaveAttribute("aria-level", "1");

  await page.keyboard.press("Tab"); // reach the app first: focus the first group directly
  await rows.nth(0).focus();
  await page.keyboard.press("ArrowRight");
  await expect(rows.nth(0)).toHaveAttribute("aria-expanded", "true");
  await expect(rows).toHaveCount(3);
  await page.keyboard.press("ArrowRight"); // into the first child
  await expect(rows.nth(1)).toBeFocused();
  await expect(rows.nth(1)).toHaveAttribute("aria-level", "2");
  await page.keyboard.press("ArrowLeft"); // back to the parent
  await expect(rows.nth(0)).toBeFocused();
  await page.keyboard.press("End");
  await expect(rows.nth(2)).toBeFocused();
  await page.keyboard.press("Home");
  await expect(rows.nth(0)).toBeFocused();
  await page.keyboard.type("b"); // typeahead
  await expect(rows.nth(2)).toBeFocused();
  await page.keyboard.press("Home");
  await page.keyboard.press("ArrowLeft"); // collapse
  await expect(rows).toHaveCount(2);
  await page.keyboard.press("Enter"); // toggle
  await expect(rows).toHaveCount(3);
});

test("expanded groups are remembered after a reload", async ({ page }) => {
  await seed(page);
  const rows = page.getByTestId("group-row");
  await rows.nth(0).click();
  await expect(rows).toHaveCount(3);
  expect(await page.evaluate(() => localStorage.getItem("postapad:group-expanded"))).toBe(
    '["alpha"]',
  );
  await page.reload();
  await expect(rows).toHaveCount(3);

  // A renamed group stays expanded after the next reload.
  await rows.nth(0).focus();
  await page.keyboard.press("F2");
  await page.getByTestId("group-name-input").fill("omega");
  await page.keyboard.press("Enter");
  await expect(page.locator('[data-path="omega"]')).toBeFocused();
  expect(await page.evaluate(() => localStorage.getItem("postapad:group-expanded"))).toBe(
    '["omega"]',
  );
  await page.reload();
  await expect(rows).toHaveCount(3);
  await expect(page.locator('[data-path="omega/inner"]')).toBeVisible();
});

test("create, rename and move a group from the keyboard", async ({ page }) => {
  await seed(page);
  const rows = page.getByTestId("group-row");

  // New top-level group.
  await page.getByTestId("group-new").click();
  const nameDialog = page.getByTestId("group-name-dialog");
  await expect(page.getByTestId("group-name-input")).toBeFocused();
  await page.getByTestId("group-name-input").fill("gamma");
  await page.keyboard.press("Enter");
  await expect(nameDialog).toBeHidden();
  await expect(rows).toHaveCount(3);
  await expect(page.locator('[data-path="gamma"]')).toBeFocused();

  // Subgroup from the menu key.
  await page.keyboard.press("Shift+F10");
  await page.getByTestId("group-new-sub").click();
  await page.getByTestId("group-name-input").fill("sub");
  await page.getByTestId("group-name-dialog-confirm").click();
  await expect(page.locator('[data-path="gamma/sub"]')).toBeFocused();
  expect(await paths(page)).toEqual(["alpha", "beta", "gamma", "gamma/sub"]);

  // A name that is not allowed shows an error and keeps the dialog open.
  await page.keyboard.press("F2");
  await page.getByTestId("group-name-input").fill("a/b");
  await page.keyboard.press("Enter");
  await expect(page.getByTestId("group-name-dialog-error")).toBeVisible();
  await page.getByTestId("group-name-input").fill("beta");
  await page.getByTestId("group-name-dialog-confirm").click();
  await expect(page.locator('[data-path="gamma/beta"]')).toBeFocused();

  // A name already used by a sibling is refused by storage and the dialog stays open.
  await page.keyboard.press("ArrowLeft"); // back to gamma
  await page.keyboard.press("F2");
  await page.getByTestId("group-name-input").fill("beta");
  await page.getByTestId("group-name-input").press("Enter");
  await expect(page.getByTestId("group-name-dialog-error")).toBeVisible();
  await page.keyboard.press("Escape");
  await expect(nameDialog).toBeHidden();
  await expect(page.locator('[data-path="gamma"]')).toBeFocused();
  expect(await paths(page)).toEqual(["alpha", "beta", "gamma", "gamma/beta"]);

  // Move "gamma/beta" under "alpha" with the Move dialog.
  await page.keyboard.press("ArrowRight");
  await page.keyboard.press("Shift+F10");
  await page.getByTestId("group-move").click();
  await expect(page.getByTestId("group-target")).toBeFocused();
  await page.getByTestId("group-target").selectOption("alpha");
  await page.getByTestId("group-move-dialog-confirm").click();
  await expect(page.locator('[data-path="alpha/beta"]')).toBeFocused();
  expect(await paths(page)).toEqual(["alpha", "alpha/beta", "alpha/inner", "beta", "gamma"]);
});

test("move a note to a group with the dialog", async ({ page }) => {
  await seed(page);
  const alpha = page.locator('[data-path="alpha"]');
  const beta = page.locator('[data-path="beta"]');
  await expect(alpha.getByTestId("group-name")).toContainText("2");
  await expect(beta.getByTestId("group-name")).toContainText("1");

  // Keyboard alternative: "Move note to group..." on the loose note.
  const loose = page.getByTestId("note-row").filter({ hasText: "Loose" });
  await loose.getByTestId("note-move").focus();
  await page.keyboard.press("Enter");
  await expect(page.getByTestId("group-target")).toBeFocused();
  await page.getByTestId("group-target").selectOption("beta");
  await page.keyboard.press("Enter");
  await expect(page.getByTestId("move-note-dialog")).toBeHidden();
  await expect(beta.getByTestId("group-name")).toContainText("2");
});

test("delete a subgroup from the menu", async ({ page }) => {
  await seed(page);
  const rows = page.getByTestId("group-row");
  await rows.nth(0).click();
  await page.locator('[data-path="alpha/inner"]').click({ button: "right" });
  await page.getByTestId("group-delete").click();
  await page.getByTestId("group-delete-confirm").click();
  await expect(page.locator('[data-path="alpha/inner"]')).toHaveCount(0);
  await expect(page.getByTestId("view-trash")).toContainText("1");
});

test("a large tree shows only the rows in view", async ({ page }) => {
  test.setTimeout(120_000); // creating many groups is slow in WebKit
  await page.goto("/");
  await page.waitForFunction(() => "__postapadTest" in globalThis);
  await page.evaluate(async () => {
    const h = window.__postapadTest;
    for (let i = 0; i < 80; i++) await h.createInGroup(`g${String(i).padStart(3, "0")}`, `N${i}`);
  });
  await expect(page.getByTestId("group-row").first()).toBeVisible();
  const n = await page.getByTestId("group-row").count();
  expect(n).toBeLessThan(40);
  await page.getByTestId("group-row").first().focus();
  await page.keyboard.press("End");
  await expect(page.locator('[data-path="g079"]')).toBeFocused();
});

// Playwright's WebKit does not run the native drag-and-drop sequence, so this one is Chromium only.
test("drag a note onto a group and a group onto a group", async ({ page, browserName }) => {
  test.skip(browserName === "webkit", "native drag and drop is not simulated in WebKit");
  await seed(page);
  const alpha = page.locator('[data-path="alpha"]');
  const beta = page.locator('[data-path="beta"]');
  const three = page.getByTestId("note-row").filter({ hasText: "Three" });
  await expect(alpha.getByTestId("group-name")).toContainText("2");
  await three.dragTo(alpha);
  await expect(alpha.getByTestId("group-name")).toContainText("3");
  await expect(beta.getByTestId("group-name")).toContainText("0");

  // Drag a group onto a group: beta moves into alpha.
  await beta.dragTo(alpha);
  await expect(page.locator(`[data-path="alpha/beta"]`)).toHaveCount(1); // alpha opens to show what arrived
  expect(await paths(page)).toEqual(["alpha", "alpha/beta", "alpha/inner"]);
  await expect(alpha.getByTestId("group-name")).toContainText("3");
});
