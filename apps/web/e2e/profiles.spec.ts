import { expect, test } from "./fixtures";
import type { Page } from "@playwright/test";

type Hook = { setBody(id: string, body: string): Promise<void>; ids(): string[] };

async function newNote(page: Page, body: string): Promise<void> {
  const before = await page.locator("[data-testid=note-row]").count();
  await page.getByTestId("new-note").click();
  await expect(page.getByTestId("note-row")).toHaveCount(before + 1);
  const ids = await page.evaluate(() =>
    (globalThis as unknown as { __postapadTest: Hook }).__postapadTest.ids(),
  );
  const id = ids[ids.length - 1]!;
  await page.evaluate(
    ([i, b]) => (globalThis as unknown as { __postapadTest: Hook }).__postapadTest.setBody(i!, b!),
    [id, body],
  );
}

const rows = (page: Page) => page.getByTestId("note-row");

test("profiles never show each other's notes and the default profile keeps existing notes", async ({
  page,
}) => {
  await page.goto("/");
  await newNote(page, "Alpha default note");
  await expect(rows(page).filter({ hasText: "Alpha default note" })).toHaveCount(1);

  // Create a profile in the Manage profiles dialog; the page reloads into it.
  await page.getByTestId("profile-chip").click();
  await page.getByTestId("cmd-profile.manage").click();
  await page.getByTestId("profile-new-name").fill("Work");
  await page.getByTestId("profile-new-create").click();
  await expect(page).toHaveURL(/profile=[0-9A-Z]{26}/);
  await expect(page.getByTestId("profile-chip")).toContainText("Work");
  await expect(rows(page)).toHaveCount(0);

  await newNote(page, "Beta work note");
  await expect(rows(page)).toHaveCount(1);
  await expect(rows(page).filter({ hasText: "Alpha" })).toHaveCount(0);

  // A reload stays in the profile.
  await page.reload();
  await expect(page.getByTestId("profile-chip")).toContainText("Work");
  await expect(rows(page).filter({ hasText: "Beta work note" })).toHaveCount(1);

  // Back to the default profile: its existing note is there, the other profile's is not.
  await page.getByTestId("profile-chip").click();
  await page.getByTestId("profile-item-default").click();
  await expect(page.getByTestId("profile-chip")).toContainText("Default");
  await expect(rows(page).filter({ hasText: "Alpha default note" })).toHaveCount(1);
  await expect(rows(page).filter({ hasText: "Beta" })).toHaveCount(0);
});
