import { expect, test } from "./fixtures";

test("shell renders menubar, sidebar and editor pane with empty states", async ({ page }) => {
  await page.goto("/");
  await expect(page.getByRole("menubar")).toBeVisible();
  for (const name of ["File", "Edit", "View", "Help"])
    await expect(page.getByRole("menuitem", { name })).toBeVisible();
  await expect(page.getByTestId("sidebar-empty")).toBeVisible();
  await expect(page.getByTestId("editor-pane")).toBeVisible();
});

test("shortcut dialog opens from the Help menu and with ?, closes with Esc", async ({ page }) => {
  await page.goto("/");
  await page.getByRole("menuitem", { name: "Help" }).click();
  await page.getByRole("menuitem", { name: /Keyboard shortcuts/ }).click();
  const dialog = page.getByRole("dialog", { name: "Keyboard shortcuts" });
  await expect(dialog).toBeVisible();
  await expect(dialog.locator("kbd").first()).toBeVisible();
  await page.keyboard.press("Escape");
  await expect(dialog).toBeHidden();

  await page.locator("body").click();
  await page.keyboard.press("Shift+Slash");
  await expect(dialog).toBeVisible();
});

test("a simulated IME composition does not trigger shortcuts, and they work afterwards", async ({
  page,
}) => {
  await page.goto("/");
  const dialog = page.getByTestId("shortcuts-dialog");
  const sidebar = page.getByTestId("sidebar");
  await expect(sidebar).toBeVisible();

  type KeyInit = Record<string, string | number | boolean>;
  const fire = async (init: KeyInit): Promise<void> => {
    await page.evaluate((i: KeyInit) => {
      document.body.dispatchEvent(
        new KeyboardEvent("keydown", { bubbles: true, cancelable: true, ...i }),
      );
    }, init);
  };

  // keydown flagged isComposing (Chromium order) and keyCode 229 (Safari order)
  await fire({ key: "?", code: "Slash", shiftKey: true, isComposing: true });
  await fire({ key: "\\", code: "Backslash", ctrlKey: true, isComposing: true });
  await fire({ key: "Process", code: "Backslash", ctrlKey: true, keyCode: 229 });
  // between compositionstart and compositionend even a plain-looking key is ignored
  await page.evaluate(() => window.dispatchEvent(new CompositionEvent("compositionstart")));
  await fire({ key: "\\", code: "Backslash", ctrlKey: true });
  await fire({ key: "?", code: "Slash", shiftKey: true });
  await expect(dialog).toBeHidden();
  await expect(sidebar).toBeVisible();

  await page.evaluate(() => window.dispatchEvent(new CompositionEvent("compositionend")));
  await fire({ key: "\\", code: "Backslash", ctrlKey: true });
  await expect(sidebar).toBeHidden();
  await fire({ key: "\\", code: "Backslash", ctrlKey: true });
  await expect(sidebar).toBeVisible();
});

test("UI zoom shortcuts work and persist across reloads", async ({ page }) => {
  await page.goto("/");
  const zoom = () =>
    page.evaluate(() => document.documentElement.style.getPropertyValue("--ui-scale"));
  await page.keyboard.press("Control+=");
  expect(await zoom()).toBe("1.1");
  await page.keyboard.press("Control+=");
  expect(await zoom()).toBe("1.25");
  await page.reload();
  expect(await zoom()).toBe("1.25");
  await page.keyboard.press("Control+-");
  expect(await zoom()).toBe("1.1");
  await page.keyboard.press("Control+0");
  expect(await zoom()).toBe("1");
});

test("sidebar splitter resizes with the keyboard and persists", async ({ page }) => {
  await page.goto("/");
  const splitter = page.getByTestId("splitter");
  await expect(splitter).toHaveAttribute("aria-valuenow", "260");
  await splitter.focus();
  await page.keyboard.press("ArrowRight");
  await expect(splitter).toHaveAttribute("aria-valuenow", "276");
  await page.reload();
  await expect(page.getByTestId("splitter")).toHaveAttribute("aria-valuenow", "276");
});

test("Korean UI strings", async ({ page }) => {
  await page.addInitScript(() => localStorage.setItem("postapad:settings", '{"lang":"ko"}'));
  await page.goto("/");
  await expect(page.getByRole("menuitem", { name: "파일" })).toBeVisible();
});
