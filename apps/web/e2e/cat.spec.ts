import { expect, test } from "./fixtures";

test.beforeEach(async ({ page }) => {
  await page.goto("/");
  await expect(page.getByTestId("sidebar")).toBeVisible();
});

test("the cat is visible by default and sits inside the sidebar", async ({ page }) => {
  const cat = page.getByTestId("cat");
  await expect(cat).toBeVisible();
  await expect(cat).toHaveAttribute("data-pose", "sitting");
  await expect(page.getByTestId("sidebar").getByTestId("cat")).toBeVisible();
  await expect(page.getByTestId("cat-button")).toHaveAccessibleName(/cat/i);
});

test("typing makes the cat watch", async ({ page }) => {
  await page.keyboard.press("a");
  await expect(page.getByTestId("cat")).toHaveAttribute("data-pose", "watching");
});

test("petting the cat shows the purr, by click and by keyboard", async ({ page }) => {
  await page.getByTestId("cat-button").click();
  await expect(page.getByTestId("cat-purr")).toBeVisible();
  await expect(page.getByTestId("cat-bubble")).not.toHaveText("");
  await page.getByTestId("cat-button").focus();
  await page.keyboard.press("Enter");
  await expect(page.getByTestId("cat")).toHaveAttribute("data-purring", "true");
});

test("the Toggle cat command hides the cat and it stays hidden after a reload", async ({
  page,
}) => {
  await page.keyboard.press("Control+k");
  await page.getByRole("dialog").getByRole("combobox").fill("toggle cat");
  await page.keyboard.press("Enter");
  await expect(page.getByTestId("cat")).toHaveCount(0);
  await page.reload();
  await expect(page.getByTestId("sidebar")).toBeVisible();
  await expect(page.getByTestId("cat")).toHaveCount(0);

  await page.keyboard.press("Control+k");
  await page.getByRole("dialog").getByRole("combobox").fill("settings");
  await page.keyboard.press("Enter");
  await page.getByTestId("settings-cat").check();
  await expect(page.getByTestId("cat")).toBeVisible();
});
