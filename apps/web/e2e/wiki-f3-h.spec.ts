import { expect, test } from "./fixtures";
import type { Page } from "@playwright/test";

type Hook = {
  createInGroup(group: string, title: string): Promise<string>;
  setBody(id: string, body: string): Promise<void>;
};

test.beforeEach(async ({ page }) => {
  await page.goto("/");
  await page.waitForFunction(() => "__postapadTest" in globalThis);
});

/** Creates a note in a group with a visible first heading, so the open editor shows its title. */
async function makeNote(page: Page, group: string, title: string): Promise<void> {
  await page.evaluate(
    async ([g, t]) => {
      const h = (globalThis as unknown as { __postapadTest: Hook }).__postapadTest;
      const id = await h.createInGroup(g!, t!);
      await h.setBody(id, `# ${t}\nbody`);
    },
    [group, title],
  );
}

async function openNoteRow(page: Page, title: string): Promise<void> {
  await page.getByTestId("note-row").filter({ hasText: title }).first().click();
  await expect(page.getByTestId("editor")).toContainText(title);
}

test("Random note from the Notes menu opens the other note", async ({ page }) => {
  await makeNote(page, "", "Solo");
  await makeNote(page, "", "Other");
  await expect(page.getByTestId("note-row")).toHaveCount(2);
  await openNoteRow(page, "Solo");
  await page.getByRole("menuitem", { name: "Notes", exact: true }).click();
  await page.locator('[data-menu="notes"] [role^="menuitem"]', { hasText: "Random note" }).click();
  await expect(page.getByTestId("editor")).toContainText("Other");
  await expect(page.getByTestId("editor")).not.toContainText("Solo");
});

test("the group breadcrumb shows the path and opens the group in the sidebar", async ({ page }) => {
  await makeNote(page, "work/meetings", "Standup");
  await openNoteRow(page, "Standup");
  const crumbs = page.locator("nav.editor-crumbs");
  await expect(crumbs.getByRole("button")).toHaveText(["work", "meetings"]);
  await crumbs.getByRole("button", { name: "work" }).click();
  await expect(page.getByTestId("sidebar")).toBeVisible();
});
