import { expect, test } from "./fixtures";

test("Help > About shows the version, the open-source table and the notices file", async ({
  page,
  request,
}) => {
  await page.goto("/");
  await page.getByTestId("menu-help").click();
  const items = page.locator('[data-menu="help"] [role="menuitem"]');
  await expect(items.last()).toContainText("About Postapad");
  await items.last().click();

  const dialog = page.getByTestId("about-dialog");
  await expect(dialog).toBeVisible();
  await expect(dialog.getByTestId("about-developer")).toHaveText("Minjae Isaac Kwon");
  await expect(dialog.getByTestId("about-version")).toHaveText(/^\d+\.\d+\.\d+$/);
  await expect(dialog.getByTestId("about-licence")).toHaveText("MIT");
  expect(await dialog.locator("[data-testid=about-oss] tbody tr").count()).toBeGreaterThan(5);
  await expect(dialog.getByTestId("about-oss")).toContainText("preact");

  const href = await dialog.getByTestId("about-notices").getAttribute("href");
  const res = await request.get(new URL(href!, page.url()).toString());
  expect(res.status()).toBe(200);
  expect(await res.text()).toContain("Pretendard");

  await dialog.getByTestId("about-close").click();
  await expect(dialog).toBeHidden();
});
