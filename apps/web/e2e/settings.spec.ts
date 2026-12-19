import { expect, test } from "./fixtures";
import { openSettingsCategory } from "./support/settings";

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
  await openSettingsCategory(page, "appearance");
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

async function openDialog(page: import("@playwright/test").Page) {
  await page.keyboard.press("Control+Shift+P");
  await page.getByRole("dialog").getByRole("combobox").fill("settings");
  await page.keyboard.press("Enter");
  const dialog = page.getByTestId("settings-dialog");
  await expect(dialog).toBeVisible();
  return dialog;
}

test("choosing a category shows only its panel", async ({ page }) => {
  await page.goto("/");
  const dialog = await openDialog(page);
  await expect(dialog.getByTestId("settings-panel-general")).toBeVisible();
  await expect(dialog.getByTestId("settings-panel-appearance")).toBeHidden();
  await expect(dialog.getByTestId("settings-lang")).toBeVisible();
  await expect(dialog.getByTestId("settings-theme")).toBeHidden();
  await dialog.getByTestId("settings-cat-appearance").click();
  await expect(dialog.getByTestId("settings-cat-appearance")).toHaveAttribute(
    "aria-selected",
    "true",
  );
  await expect(dialog.getByTestId("settings-panel-appearance")).toBeVisible();
  await expect(dialog.getByTestId("settings-panel-general")).toBeHidden();
  await expect(dialog.getByTestId("settings-theme")).toBeVisible();
  // The dialog keeps its size when the category changes.
  const a = await dialog.boundingBox();
  await dialog.getByTestId("settings-cat-lists").click();
  const b = await dialog.boundingBox();
  expect(b?.height).toBe(a?.height);
  expect(b?.width).toBe(a?.width);
});

test("the category list works from the keyboard", async ({ page }) => {
  await page.goto("/");
  const dialog = await openDialog(page);
  await expect(dialog.getByTestId("settings-cat-general")).toHaveAttribute("tabindex", "0");
  await expect(dialog.getByTestId("settings-cat-appearance")).toHaveAttribute("tabindex", "-1");
  await dialog.getByTestId("settings-cat-general").focus();
  await page.keyboard.press("ArrowDown");
  await expect(dialog.getByTestId("settings-cat-appearance")).toBeFocused();
  await expect(dialog.getByTestId("settings-panel-appearance")).toBeVisible();
  await page.keyboard.press("End");
  await expect(dialog.getByTestId("settings-cat-advanced")).toBeFocused();
  await expect(dialog.getByTestId("settings-panel-advanced")).toBeVisible();
  await page.keyboard.press("ArrowDown");
  await expect(dialog.getByTestId("settings-cat-general")).toBeFocused();
  await page.keyboard.press("ArrowUp");
  await expect(dialog.getByTestId("settings-cat-advanced")).toBeFocused();
  await page.keyboard.press("Home");
  await expect(dialog.getByTestId("settings-cat-general")).toBeFocused();
  await expect(dialog.getByTestId("settings-panel-general")).toBeVisible();
});

test("a reload from Settings reopens on the category that asked for it", async ({ page }) => {
  await page.goto("/");
  // The app reads the mark once, when it starts. Set it only after this page's app has started, or the first
  // page would take it (a slow start used to do exactly that) and the reload would find nothing.
  await expect(page.getByTestId("settings-dialog")).toBeAttached();
  await page.evaluate(() => sessionStorage.setItem("postapad:reopen-settings", "settings-git"));
  await page.reload();
  const dialog = page.getByTestId("settings-dialog");
  await expect(dialog).toBeVisible();
  await expect(dialog.getByTestId("settings-cat-git")).toHaveAttribute("aria-selected", "true");
  await expect(dialog.getByTestId("settings-panel-git")).toBeVisible();
  await expect(dialog.locator("#settings-git")).toBeInViewport();
});

test("on a narrow window the categories become a row of tabs above the settings", async ({
  page,
}) => {
  await page.setViewportSize({ width: 390, height: 800 });
  await page.goto("/");
  const dialog = await openDialog(page);
  const tablist = dialog.getByRole("tablist");
  await expect(tablist).toHaveAttribute("aria-orientation", "horizontal");
  // Measured in one evaluation, so an opening animation cannot skew the comparison.
  const r = await page.evaluate(() => {
    const box = (id: string) => {
      const b = document.querySelector(`[data-testid="${id}"]`)?.getBoundingClientRect();
      return { x: b?.x ?? 0, y: b?.y ?? 0, h: b?.height ?? 0 };
    };
    return {
      first: box("settings-cat-general"),
      second: box("settings-cat-appearance"),
      panel: box("settings-panel-general"),
    };
  });
  expect(Math.abs(r.second.y - r.first.y)).toBeLessThan(1);
  expect(r.second.x).toBeGreaterThan(r.first.x);
  expect(r.panel.y).toBeGreaterThan(r.first.y + r.first.h - 1);
  await dialog.getByTestId("settings-cat-general").focus();
  await page.keyboard.press("ArrowRight");
  await expect(dialog.getByTestId("settings-cat-appearance")).toBeFocused();
});
