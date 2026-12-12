import { expect, test } from "./fixtures";
import { openSettingsCategory } from "./support/settings";

test("switching Style to Cubical sets data-style, shapes the editor sheet and keeps the menubar usable", async ({
  page,
}) => {
  await page.setViewportSize({ width: 1280, height: 800 });
  // Cubical is the default; start from a stored Classic choice so the switch is what is tested.
  await page.addInitScript(() => {
    if (!sessionStorage.getItem("seeded")) {
      localStorage.setItem("postapad:settings", '{"uiStyle":"classic"}');
      sessionStorage.setItem("seeded", "1");
    }
  });
  await page.goto("/");
  const html = page.locator("html");
  await expect(html).toHaveAttribute("data-style", "classic");
  const pane = page.getByTestId("editor-pane");
  await expect(pane).toBeVisible();
  expect(await pane.evaluate((el) => getComputedStyle(el).borderTopLeftRadius)).toBe("0px");

  await page.keyboard.press("Control+Shift+P");
  await page.getByRole("dialog").getByRole("combobox").fill("settings");
  await page.keyboard.press("Enter");
  const dialog = page.getByTestId("settings-dialog");
  await expect(dialog).toBeVisible();
  await openSettingsCategory(page, "appearance");
  await dialog.getByLabel("Style").selectOption("cubical");
  await expect(html).toHaveAttribute("data-style", "cubical");
  await page.keyboard.press("Escape");
  await expect(dialog).toBeHidden();

  const radius = await pane.evaluate((el) => parseFloat(getComputedStyle(el).borderTopLeftRadius));
  expect(radius).toBeGreaterThan(0);

  const menubar = page.getByRole("menubar");
  await expect(menubar).toBeVisible();
  const first = menubar.getByRole("menuitem").first();
  await first.click();
  await expect(page.getByRole("menu").first()).toBeVisible();
});
