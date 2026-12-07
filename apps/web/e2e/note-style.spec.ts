// Per-note colour, shape and pin: the picker (keyboard), the row badge, the pinned filter and the palette.
import type { Page } from "@playwright/test";
import { expect, test } from "./fixtures";

type Hook = {
  createInGroup(group: string, title: string): Promise<string>;
  text(id: string): Promise<string>;
};

const seed = async (page: Page): Promise<string[]> => {
  await page.goto("/");
  await page.waitForFunction(() => "__postapadTest" in globalThis);
  return page.evaluate(async () => {
    const h = (window as unknown as { __postapadTest: Hook }).__postapadTest;
    return [await h.createInGroup("", "Alpha"), await h.createInGroup("", "Beta")];
  });
};

const row = (page: Page, title: string) => page.getByTestId("note-row").filter({ hasText: title });

test("the picker sets colour and shape from the keyboard and the row shows a labelled badge", async ({
  page,
}) => {
  const [alpha] = await seed(page);
  const r = row(page, "Alpha");
  await expect(r.getByTestId("note-badge")).toHaveCount(0);

  await r.locator(".note-open").click();
  await r.getByTestId("note-style").click();
  const dialog = page.getByTestId("note-style-dialog");
  await expect(dialog).toBeVisible();
  await expect(dialog.getByRole("radio", { name: "Yellow" })).toBeFocused();
  await page.keyboard.press("ArrowDown"); // radio group: next colour (orange)
  await expect(dialog.getByRole("radio", { name: "Orange" })).toBeChecked();
  await dialog.getByRole("radio", { name: "Teal" }).check();
  await dialog.getByRole("radio", { name: "Circle" }).check();
  await dialog.getByTestId("note-style-dialog-confirm").click();
  await expect(dialog).toBeHidden();

  const badge = r.getByTestId("note-badge");
  await expect(badge).toHaveAttribute("aria-label", "Teal, Circle");
  await expect(badge).toHaveAttribute("data-shape", "circle");
  const text = await page.evaluate(
    (id) => (window as unknown as { __postapadTest: Hook }).__postapadTest.text(id),
    alpha!,
  );
  expect(text).toMatch(/^color: teal$/m);
  expect(text).toMatch(/^shape: circle$/m);

  // Back to the defaults removes the keys and the badge.
  await r.locator(".note-open").click();
  await r.getByTestId("note-style").click();
  await dialog.getByRole("radio", { name: "Yellow" }).check();
  await dialog.getByRole("radio", { name: "Square" }).check();
  await dialog.getByTestId("note-style-dialog-confirm").click();
  await expect(r.getByTestId("note-badge")).toHaveCount(0);
  const reset = await page.evaluate(
    (id) => (window as unknown as { __postapadTest: Hook }).__postapadTest.text(id),
    alpha!,
  );
  expect(reset).not.toMatch(/^(color|shape):/m);
});

test("Escape closes the picker without a change and returns the focus", async ({ page }) => {
  await seed(page);
  await row(page, "Alpha").locator(".note-open").click();
  const btn = row(page, "Alpha").getByTestId("note-style");
  await btn.click();
  await page.getByRole("radio", { name: "Red" }).check();
  await page.keyboard.press("Escape");
  await expect(page.getByTestId("note-style-dialog")).toBeHidden();
  await expect(btn).toBeFocused();
  await expect(row(page, "Alpha").getByTestId("note-badge")).toHaveCount(0);
});

test("pin toggle and the pinned filter", async ({ page }) => {
  await seed(page);
  await expect(page.getByTestId("note-row")).toHaveCount(2);
  const pinBtn = row(page, "Beta").getByRole("button", { name: "Pin note" });
  await pinBtn.click();
  const filter = page.getByTestId("pinned-filter");
  await filter.click();
  await expect(filter).toHaveAttribute("aria-pressed", "true");
  await expect(page.getByTestId("note-row")).toHaveCount(1);
  await expect(page.getByTestId("note-row")).toContainText("Beta");
  await row(page, "Beta").getByRole("button", { name: "Unpin note" }).click();
  await expect(page.getByTestId("sidebar-empty")).toContainText("No pinned notes");
  await filter.click();
  await expect(page.getByTestId("note-row")).toHaveCount(2);
});

test("palette commands set the colour and shape of the open note and toggle the filter", async ({
  page,
}) => {
  const [alpha] = await seed(page);
  await row(page, "Alpha").locator(".note-open").click();
  await expect(row(page, "Alpha")).toHaveAttribute("data-selected", "true");
  const runPalette = async (query: string) => {
    await page.keyboard.press("Control+Shift+P");
    const box = page.getByRole("dialog", { name: "Command palette" }).getByRole("combobox");
    await box.fill(query);
    await page.keyboard.press("Enter");
  };
  await runPalette("Note color: Blue");
  await expect(row(page, "Alpha").getByTestId("note-badge")).toHaveAttribute(
    "aria-label",
    "Blue, Square",
  );
  await runPalette("Note shape: Rounded");
  await expect(row(page, "Alpha").getByTestId("note-badge")).toHaveAttribute(
    "aria-label",
    "Blue, Rounded",
  );
  const text = await page.evaluate(
    (id) => (window as unknown as { __postapadTest: Hook }).__postapadTest.text(id),
    alpha!,
  );
  expect(text).toMatch(/^color: blue$/m);
  expect(text).toMatch(/^shape: rounded$/m);
  await runPalette("Show only pinned notes");
  await expect(page.getByTestId("pinned-filter")).toHaveAttribute("aria-pressed", "true");
});
