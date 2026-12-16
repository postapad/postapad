import { expect, test } from "./fixtures";

test("an overflowing menu shows scroll hints and scrolls on hover", async ({ page }) => {
  await page.setViewportSize({ width: 1100, height: 300 });
  await page.goto("/");
  await expect(page.getByTestId("editor-pane")).toBeVisible();
  const menus = page.locator(".menubar [data-top]");
  const count = await menus.count();
  let id = "";
  for (let i = 0; i < count && !id; i++) {
    const top = menus.nth(i);
    await top.click();
    const pop = page.locator(".menu-pop");
    const over = await pop.evaluate((el) => el.scrollHeight > el.clientHeight + 1);
    if (over) id = (await top.getAttribute("data-top"))!;
    else {
      await expect(pop).not.toHaveAttribute("data-more-down", "");
      await expect(page.locator('.menu-scroll-strip[data-scroll-strip="down"]')).toBeHidden();
      await page.keyboard.press("Escape");
    }
  }
  expect(id).not.toBe("");
  const pop = page.locator(".menu-pop");
  const down = pop.locator('[data-scroll-strip="down"]');
  const up = pop.locator('[data-scroll-strip="up"]');
  await expect(down).toBeVisible();
  await expect(up).toBeHidden();
  await expect(down).toHaveAttribute("aria-hidden", "true");
  await down.hover();
  await expect.poll(() => pop.evaluate((el) => el.scrollTop)).toBeGreaterThan(0);
  await expect(up).toBeVisible();
  await expect(down).toBeHidden({ timeout: 20_000 });
  const atEnd = await pop.evaluate((el) => el.scrollHeight - el.clientHeight - el.scrollTop);
  expect(atEnd).toBeLessThanOrEqual(1);
  await expect(pop).toBeVisible(); // hovering did not close the menu
  await page.mouse.move(600, 150);
  // At a roomy height the same menu fits and shows no hint.
  await page.keyboard.press("Escape");
  await page.setViewportSize({ width: 1100, height: 1400 });
  await page.getByTestId(`menu-${id}`).click();
  await expect(pop).toBeVisible();
  await expect(down).toBeHidden();
  // Shrinking the window while it is open re-fits the menu and brings the hint back.
  await page.setViewportSize({ width: 1100, height: 300 });
  await expect(down).toBeVisible();
  await page.mouse.move(600, 150);
  await page.setViewportSize({ width: 1100, height: 1400 });
  await expect(down).toBeHidden();
  await expect(page.locator(".menu-scroll-strip:visible")).toHaveCount(0);
});
