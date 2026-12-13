// Find in note (Ctrl+F), go to note (Ctrl+Shift+F), new note in a new window (Ctrl+Alt+N) and Ctrl+D (own window).
import { ulid } from "@postapad/core";
import { expect, test } from "./fixtures";
import { seedNotes } from "./support/seed";

const note = (title: string, body: string) =>
  `---\nid: ${ulid()}\ncreated: 2026-01-01T00:00:00Z\npostapad: 1\n---\n# ${title}\n\n${body}\n`;

test.beforeEach(async ({ page }) => {
  await page.goto("/");
  await page.waitForFunction(() => "__postapadTest" in globalThis);
  await seedNotes(page, [note("Alpha", "apple banana apple"), note("Beta", "cherry")]);
  await page.reload();
  await page.getByTestId("note-row").first().waitFor();
  await page.getByTestId("note-row").filter({ hasText: "Alpha" }).locator(".note-open").click();
  await page.locator(".cm-content").waitFor();
  // The editor turns editable a moment after it appears; a click before that loses its focus again.
  await expect(page.locator(".cm-content")).toHaveAttribute("contenteditable", "true");
  await expect(page.getByTestId("note-row").filter({ hasText: "Alpha" })).toHaveAttribute(
    "data-selected",
    "true",
  );
  await expect(page.locator(".cm-content")).toContainText("apple banana apple");
});

for (const mode of ["Markdown", "Formatted"] as const) {
  test(`Ctrl+F finds and replaces inside the note (${mode})`, async ({ page }) => {
    await page.getByRole("button", { name: mode, exact: true }).click();
    await page.locator(".cm-content").click();
    await page.keyboard.press("Control+KeyF");
    const panel = page.locator(".cm-search");
    await expect(panel).toBeVisible();
    await expect(panel.locator("input[name=search]")).toBeFocused();
    await page.keyboard.type("apple");
    await expect(page.locator(".cm-searchMatch")).toHaveCount(2);
    await panel.locator("input[name=replace]").fill("pear");
    await panel.getByRole("button", { name: "replace all" }).click();
    await expect(page.locator(".cm-content")).toContainText("pear banana pear");
    await page.keyboard.press("Escape");
    await expect(panel).toHaveCount(0);
  });
}

test("Ctrl+Shift+F opens note search", async ({ page }) => {
  await page.locator(".cm-content").click();
  await page.keyboard.press("Control+Shift+KeyF");
  const palette = page.getByTestId("command-palette");
  await expect(palette.getByRole("combobox")).toBeFocused();
  await expect(palette.getByRole("combobox")).toHaveValue("");
});

test("Ctrl+Alt+N opens a new note in a new window, Ctrl+D moves the note to its own window", async ({
  page,
}) => {
  const before = await page.getByTestId("note-row").count();
  const popup = page.waitForEvent("popup");
  await page.locator(".cm-content").click();
  await page.keyboard.press("Control+Alt+KeyN");
  await (await popup).waitForLoadState();
  await expect(page.getByTestId("note-row")).toHaveCount(before + 1);

  const second = page.waitForEvent("popup");
  await page.getByTestId("note-row").nth(1).locator(".note-open").click();
  await page.locator(".cm-content").click();
  await page.keyboard.press("Control+KeyD");
  await (await second).waitForLoadState();
});
