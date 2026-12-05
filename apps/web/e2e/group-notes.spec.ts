// Groups show their notes: expand, double-click to list one group, and take a note out of its group.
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

test("a group opens to show its notes, and a click opens one", async ({ page }) => {
  await seed(page);
  const alpha = page.locator('[data-path="alpha"]');
  const notes = page.getByTestId("group-note");
  await expect(notes).toHaveCount(0);
  await alpha.click();
  await expect(notes).toHaveCount(1);
  await expect(notes.first()).toContainText("One");
  await expect(alpha.getByTestId("group-count")).toHaveText("2");
  await notes.first().click();
  await expect(notes.first()).toHaveAttribute("data-selected", "true");
  await alpha.click();
  await expect(notes).toHaveCount(0);
});

test("double-clicking a group lists only its notes, with a way back", async ({ page }) => {
  await seed(page);
  const list = page.getByTestId("note-row");
  await expect(list).toHaveCount(4);
  await page.locator('[data-path="alpha"]').dblclick();
  await expect(page.getByTestId("group-filter")).toContainText("alpha");
  await expect(list).toHaveCount(2);
  await expect(list.filter({ hasText: "Three" })).toHaveCount(0);
  await page.getByTestId("group-filter-clear").click();
  await expect(page.getByTestId("group-filter")).toHaveCount(0);
  await expect(list).toHaveCount(4);

  // The same from the keyboard: the group menu.
  await page.locator('[data-path="beta"]').focus();
  await page.keyboard.press("Shift+F10");
  await page.getByTestId("group-show-notes").click();
  await expect(list).toHaveCount(1);
});

test("remove a note from its group with the context menu", async ({ page }) => {
  await seed(page);
  const alpha = page.locator('[data-path="alpha"]');
  const beta = page.locator('[data-path="beta"]');
  const three = page.getByTestId("note-row").filter({ hasText: "Three" });
  await three.click({ button: "right" });
  await page.getByTestId("note-menu-ungroup").click();
  await expect(beta.getByTestId("group-count")).toHaveText("0");
  await expect(alpha.getByTestId("group-count")).toHaveText("2");
  await expect(page.getByTestId("group-root-drop")).toContainText("2");
  // A note that is in no group has no such item.
  await three.click({ button: "right" });
  await expect(page.getByTestId("note-menu-move")).toBeVisible();
  await expect(page.getByTestId("note-menu-ungroup")).toHaveCount(0);
  await page.keyboard.press("Escape");

  // From the group tree itself.
  await alpha.click();
  await page.getByTestId("group-note").first().click({ button: "right" });
  await page.getByTestId("note-menu-ungroup").click();
  await expect(alpha.getByTestId("group-count")).toHaveText("1");
  await expect(page.getByTestId("group-note")).toHaveCount(0);
});

// Playwright's WebKit does not run the native drag-and-drop sequence, so this one is Chromium only.
test("drag a note onto the No group row", async ({ page, browserName }) => {
  test.skip(browserName === "webkit", "native drag and drop is not simulated in WebKit");
  await seed(page);
  const beta = page.locator('[data-path="beta"]');
  await expect(beta.getByTestId("group-count")).toHaveText("1");
  await expect(page.getByTestId("group-root-drop")).toContainText("1");
  await page
    .getByTestId("note-row")
    .filter({ hasText: "Three" })
    .dragTo(page.getByTestId("group-root-drop"));
  await expect(beta.getByTestId("group-count")).toHaveText("0");
});
