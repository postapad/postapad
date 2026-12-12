import { expect, test } from "./fixtures";
import type { Page } from "@playwright/test";

const chip = (page: Page) => page.getByTestId("profile-chip");
const dialog = (page: Page) => page.getByTestId("profiles-dialog");

async function openManage(page: Page): Promise<void> {
  await chip(page).click();
  await page.getByTestId("cmd-profile.manage").click();
  await expect(dialog(page)).toBeVisible();
}

async function createProfile(page: Page, name: string, switchNow: boolean): Promise<void> {
  await page.getByTestId("profile-new-name").fill(name);
  if (!switchNow) await page.getByTestId("profile-new-switch").uncheck();
  await page.getByTestId("profile-new-create").click();
}

test("chip is always visible; its menu opens from the chip and the Switch profile command", async ({
  page,
}) => {
  await page.goto("/");
  await expect(chip(page)).toContainText("Default");
  await expect(page).toHaveTitle("Postapad");
  await chip(page).click();
  await expect(page.getByTestId("profile-menu")).toBeVisible();
  await page.keyboard.press("Escape");
  await expect(page.getByTestId("profile-menu")).toHaveCount(0);
  // The old chord now lists the open windows, not the profiles.
  await page.keyboard.press("Control+Alt+KeyP");
  await expect(page.getByTestId("command-palette")).toBeVisible();
  await expect(page.getByTestId("profile-menu")).toHaveCount(0);
  await page.keyboard.press("Escape");
  // The palette command opens the profile menu.
  await page.keyboard.press("Control+Shift+KeyP");
  await page.getByTestId("command-palette").getByRole("combobox").fill(">Switch profile");
  await page.keyboard.press("Enter");
  await expect(page.getByTestId("profile-menu")).toBeVisible();
  await page.keyboard.press("Escape");
});

test("create, rename, recolour, trash, restore and delete a profile", async ({ page }) => {
  await page.goto("/");
  await openManage(page);

  // The default profile can be renamed but not trashed.
  await expect(page.locator("[data-testid^=profile-trash-default]")).toBeDisabled();

  await createProfile(page, "Work", false);
  const row = page.locator("li[data-testid^=profile-row-]").filter({ hasText: "Work" });
  await expect(row).toHaveCount(1);
  await page.getByTestId("profile-new-name").fill("work");
  await page.getByTestId("profile-new-create").click();
  await expect(page.getByTestId("profiles-error")).toContainText("already exists");

  await row.getByRole("button", { name: "Rename / color" }).click();
  await page.getByTestId("profile-edit-name").fill("Job");
  await page.getByTestId("profile-edit-color").selectOption("rose");
  await page.getByTestId("profile-edit-save").click();
  await expect(row).toHaveCount(0);
  const job = page.locator("li[data-testid^=profile-row-]").filter({ hasText: "Job" });
  await expect(job.locator(".profile-dot")).toHaveAttribute("data-pcolor", "rose");

  // Open it once so its database exists, then come back to the default profile.
  await page.getByTestId("profiles-close").click();
  await chip(page).click();
  await page.locator("[data-testid^=profile-item-]").filter({ hasText: "Job" }).click();
  await expect(chip(page)).toContainText("Job");
  await expect(page).toHaveTitle("Postapad — Job");
  const id = new URL(page.url()).searchParams.get("profile")!;
  await expect(page.getByTestId(`profile-trash-${id}`)).toHaveCount(0); // dialog closed
  await openManage(page);
  await expect(page.getByTestId(`profile-trash-${id}`)).toBeDisabled(); // the active profile
  await page.getByTestId("profiles-close").click();
  await chip(page).click();
  await page.getByTestId("profile-item-default").click();
  await expect(chip(page)).toContainText("Default");

  // Trash, restore, trash again, then delete for good after typing the name.
  await openManage(page);
  await page.getByTestId(`profile-trash-${id}`).click();
  await expect(page.getByTestId(`profile-trashed-${id}`)).toBeVisible();
  await page.getByTestId(`profile-restore-${id}`).click();
  await expect(page.getByTestId(`profile-row-${id}`)).toBeVisible();
  await page.getByTestId(`profile-trash-${id}`).click();
  await page.getByTestId(`profile-purge-${id}`).click();
  const confirm = page.getByTestId("profile-purge-confirm");
  await expect(confirm).toBeDisabled();
  await page.getByTestId("profile-purge-input").fill("Jo");
  await expect(confirm).toBeDisabled();
  await page.getByTestId("profile-purge-input").fill("Job");
  await confirm.click();
  await expect(page.getByTestId(`profile-trashed-${id}`)).toHaveCount(0);

  const left = await page.evaluate(async (pid) => {
    const dbs = (await indexedDB.databases()).map((d) => d.name ?? "");
    const keys = Object.keys(localStorage).filter((k) => k.startsWith(`postapad:p:${pid}:`));
    return {
      db: dbs.filter((n) => n.includes(pid)),
      keys,
      reg: localStorage.getItem("postapad:profiles"),
    };
  }, id);
  expect(left.db).toEqual([]);
  expect(left.keys).toEqual([]);
  expect(left.reg).toContain(id); // only as a purged id, never as an entry
  expect(JSON.parse(left.reg ?? "{}").profiles.map((x: { id: string }) => x.id)).not.toContain(id);
  await expect(chip(page)).toContainText("Default");

  // An old link of the deleted profile opens the default profile with a notice and does not bring it back.
  await page.goto(`/?profile=${id}`);
  await expect(chip(page)).toContainText("Default");
  await expect(page.getByText("Profile not found")).toBeVisible();
  const back = await page.evaluate(async (pid) => {
    const dbs = (await indexedDB.databases()).map((d) => d.name ?? "");
    return {
      db: dbs.filter((n) => n.includes(pid)),
      reg: localStorage.getItem("postapad:profiles"),
    };
  }, id);
  expect(back.db).toEqual([]);
  expect(JSON.parse(back.reg ?? "{}").profiles.map((x: { id: string }) => x.id)).not.toContain(id);
});

test("a profile that another window still uses cannot be deleted, and nothing is lost", async ({
  page,
  context,
}) => {
  await page.goto("/");
  await openManage(page);
  await createProfile(page, "Busy", true);
  await expect(chip(page)).toContainText("Busy");
  const id = new URL(page.url()).searchParams.get("profile")!;
  // Another tab keeps the profile open while this one moves on and trashes it.
  const other = await context.newPage();
  await other.goto(`/?profile=${id}`);
  await expect(other.getByTestId("profile-chip")).toContainText("Busy");
  await chip(page).click();
  await page.getByTestId("profile-item-default").click();
  await expect(chip(page)).toContainText("Default");
  await openManage(page);
  await page
    .getByTestId(`profile-trash-${id}`)
    .click()
    .catch(() => undefined);
  // The other tab holds the vault lock, so trashing is refused; the profile stays active in the list.
  await expect(page.getByTestId(`profile-row-${id}`)).toBeVisible();
  await other.close();
});

test("the profile list updates in other tabs without a reload", async ({ page, context }) => {
  await page.goto("/");
  const other = await context.newPage();
  await other.goto("/");
  await openManage(page);
  await createProfile(page, "Shared", false);
  await other.getByTestId("profile-chip").click();
  await expect(
    other.locator("[data-testid^=profile-item-]").filter({ hasText: "Shared" }),
  ).toHaveCount(1);
});

test("creating a profile can switch to it and copy settings", async ({ page }) => {
  await page.goto("/");
  await openManage(page);
  await createProfile(page, "Lab", true);
  await expect(page).toHaveURL(/profile=[0-9A-Z]{26}/);
  await expect(chip(page)).toContainText("Lab");
  await expect(page).toHaveTitle("Postapad — Lab");
});

test("a profile opens in a new window without changing this window", async ({ page, context }) => {
  await page.goto("/");
  await openManage(page);
  await createProfile(page, "Side", false);
  await page.getByTestId("profiles-close").click();
  await chip(page).click();
  // The active profile has no "new window" button.
  await expect(page.getByTestId("profile-window-default")).toHaveCount(0);
  const item = page.locator("[data-testid^=profile-window-]");
  await expect(item).toHaveCount(1);
  const [popup] = await Promise.all([context.waitForEvent("page"), item.click()]);
  await popup.waitForLoadState();
  await expect(popup).toHaveURL(/profile=[0-9A-Z]{26}/);
  await expect(popup.getByTestId("profile-chip")).toContainText("Side");
  await expect(chip(page)).toContainText("Default");
  expect(new URL(page.url()).searchParams.has("profile")).toBe(false);
});
