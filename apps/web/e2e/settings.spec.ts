import { expect, test } from "./fixtures";

const KEY = "postapad:settings";

test("a setting changed in the dialog persists across a reload and keeps unknown keys", async ({
  page,
}) => {
  await page.addInitScript(
    ({ k }: { k: string }) => {
      if (!sessionStorage.getItem("seeded")) {
        localStorage.setItem(k, JSON.stringify({ futureKey: { a: 1 } }));
        sessionStorage.setItem("seeded", "1");
      }
    },
    { k: KEY },
  );
  await page.goto("/");
  await page.keyboard.press("Control+Shift+P");
  await page.getByRole("dialog").getByRole("combobox").fill("settings");
  await page.keyboard.press("Enter");
  const dialog = page.getByTestId("settings-dialog");
  await expect(dialog).toBeVisible();
  await expect(dialog.getByRole("heading", { name: "Appearance" })).toBeVisible();

  await dialog.getByLabel("Accent color").selectOption("green");
  await dialog.getByLabel("High contrast").check();
  await dialog.getByLabel("Text size").selectOption("1.25");
  const html = page.locator("html");
  await expect(html).toHaveAttribute("data-accent", "green");
  await expect(html).toHaveAttribute("data-contrast", "high");

  await page.keyboard.press("Escape");
  await expect(dialog).toBeHidden();
  await page.reload();
  await expect(html).toHaveAttribute("data-accent", "green");
  await expect(html).toHaveAttribute("data-contrast", "high");

  const stored = await page.evaluate((k) => JSON.parse(localStorage.getItem(k) ?? "{}"), KEY);
  expect(stored).toMatchObject({
    accent: "green",
    highContrast: true,
    fontScale: 1.25,
    futureKey: { a: 1 },
  });
});
