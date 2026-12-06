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

test("at phone width the cat stays inside the sidebar and overlaps no other button", async ({
  page,
}) => {
  await page.setViewportSize({ width: 390, height: 700 });
  await expect(page.getByTestId("sidebar")).toBeVisible();
  const sidebar = page.getByTestId("sidebar");
  // The overlay sidebar slides in at phone width (Cubical motion); measure once its animations are done.
  await sidebar.evaluate((el) => Promise.all(el.getAnimations().map((a) => a.finished)));
  const catBox = (await page.getByTestId("cat").boundingBox())!;
  const sideBox = (await sidebar.boundingBox())!;
  expect(catBox.x).toBeGreaterThanOrEqual(sideBox.x - 1);
  expect(catBox.x + catBox.width).toBeLessThanOrEqual(sideBox.x + sideBox.width + 1);
  expect(catBox.y + catBox.height).toBeLessThanOrEqual(sideBox.y + sideBox.height + 1);
  const buttons = sidebar.locator("button:not([data-testid='cat-button'])");
  for (let i = 0; i < (await buttons.count()); i++) {
    const b = await buttons.nth(i).boundingBox();
    if (!b || b.width === 0 || b.height === 0) continue;
    const apart =
      b.y + b.height <= catBox.y + 0.5 ||
      b.y >= catBox.y + catBox.height - 0.5 ||
      b.x + b.width <= catBox.x + 0.5 ||
      b.x >= catBox.x + catBox.width - 0.5;
    expect(apart, `button ${i} overlaps the cat strip`).toBe(true);
  }
});
