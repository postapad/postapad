import { expect, type Page } from "@playwright/test";

export type SettingsCategory =
  | "general"
  | "appearance"
  | "lists"
  | "editor"
  | "notes"
  | "history"
  | "links"
  | "ai"
  | "git"
  | "sharing"
  | "remote"
  | "plugins";

/** Pick a category in the open Settings dialog and wait for its panel. */
export async function openSettingsCategory(page: Page, id: SettingsCategory): Promise<void> {
  await expect(page.getByTestId("settings-dialog")).toBeVisible();
  await page.getByTestId(`settings-cat-${id}`).click();
  await expect(page.getByTestId(`settings-panel-${id}`)).toBeVisible();
}
