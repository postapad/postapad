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

  await page.getByTestId("sidebar-empty").click(); // outside the editor: a bare "?" is a shortcut there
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

test.describe("command palette", () => {
  test("opens with Ctrl+Shift+P, filters, runs a command and returns focus", async ({ page }) => {
    await page.goto("/");
    const palette = page.getByRole("dialog", { name: "Command palette" });
    const splitter = page.getByTestId("splitter");
    await splitter.focus();
    await page.keyboard.press("Control+Shift+P");
    await expect(palette).toBeVisible();
    const input = palette.getByRole("combobox");
    await expect(input).toBeFocused();
    // disabled commands are not listed (no note is selected)
    await expect(palette.getByText("Move note to trash")).toHaveCount(0);

    await input.fill("show sidebar");
    const items = palette.getByTestId("palette-item");
    await expect(items).toHaveCount(1);
    await expect(items.first()).toContainText("Show sidebar");
    await expect(items.first().locator("kbd")).toHaveText(/Ctrl\+\\|Cmd\+\\/);
    await page.keyboard.press("Enter");
    await expect(palette).toBeHidden();
    await expect(page.getByTestId("sidebar")).toBeHidden();

    // Esc closes and focus returns to the previous element
    await page.keyboard.press("Control+\\");
    await expect(page.getByTestId("sidebar")).toBeVisible();
    await page.getByTestId("splitter").focus();
    await page.keyboard.press("Control+Shift+P");
    await expect(palette).toBeVisible();
    await page.keyboard.press("Escape");
    await expect(palette).toBeHidden();
    await expect(page.getByTestId("splitter")).toBeFocused();

    // most used first with an empty query
    await page.keyboard.press("Control+Shift+P");
    await expect(palette.getByTestId("palette-item").first()).toContainText("Show sidebar");
    await page.keyboard.press("ArrowDown");
    await expect(palette.getByTestId("palette-item").nth(1)).toHaveAttribute(
      "aria-selected",
      "true",
    );
  });

  test("opens from the View menu", async ({ page }) => {
    await page.goto("/");
    await page.getByRole("menuitem", { name: "View" }).click();
    await page.getByRole("menuitem", { name: /Command palette/ }).click();
    await expect(page.getByRole("dialog", { name: "Command palette" })).toBeVisible();
  });

  test("Enter during an IME composition does not run a command", async ({ page }) => {
    await page.goto("/");
    const palette = page.getByRole("dialog", { name: "Command palette" });
    await page.getByTestId("splitter").focus();
    await page.keyboard.press("Control+Shift+P");
    const input = palette.getByRole("combobox");
    await input.fill("sidebar");
    await expect(page.getByTestId("sidebar")).toBeVisible();
    await input.evaluate((el) => {
      el.dispatchEvent(new CompositionEvent("compositionstart", { bubbles: true }));
      el.dispatchEvent(
        new KeyboardEvent("keydown", {
          key: "Enter",
          bubbles: true,
          cancelable: true,
          isComposing: true,
        }),
      );
      el.dispatchEvent(
        new KeyboardEvent("keydown", {
          key: "Process",
          keyCode: 229,
          bubbles: true,
          cancelable: true,
        }),
      );
      // A plain-looking Enter between compositionstart and compositionend: only the composition listeners
      // (lower-case event names) know a composition is active.
      el.dispatchEvent(
        new KeyboardEvent("keydown", { key: "Enter", bubbles: true, cancelable: true }),
      );
    });
    await expect(palette).toBeVisible();
    await expect(page.getByTestId("sidebar")).toBeVisible();
    await input.evaluate((el) =>
      el.dispatchEvent(new CompositionEvent("compositionend", { bubbles: true })),
    );
    await page.keyboard.press("Enter");
    await expect(palette).toBeHidden();
    await expect(page.getByTestId("sidebar")).toBeHidden();
  });
});
