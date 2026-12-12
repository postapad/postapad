// Tamper-evident history in the app: the Settings switch, verifying one note and everything, copying a receipt and
// a pasted receipt that does not match. Chromium only (clipboard permissions).
import type { Page } from "@playwright/test";
import { expect, test } from "./fixtures";
import { openSettingsCategory } from "./support/settings";

interface Store {
  ids(): string[];
  text(id: string): Promise<string>;
}
const ids = (page: Page) =>
  page.evaluate(() => (globalThis as unknown as { __postapadTest: Store }).__postapadTest.ids());
const stored = (page: Page, id: string) =>
  page.evaluate(
    (i) => (globalThis as unknown as { __postapadTest: Store }).__postapadTest.text(i),
    id,
  );
const content = (page: Page) => page.locator(".editor-host .cm-content");
const body = (full: string) => full.replace(/^---\r?\n[\s\S]*?\r?\n---\r?\n/, "");

async function open(page: Page): Promise<void> {
  await page.addInitScript(() => {
    (window as unknown as { __postapadE2E: boolean }).__postapadE2E = true;
  });
  await page.goto("/");
  await page.waitForFunction(() => "__postapadTest" in globalThis && "__postapadEditor" in window);
}

async function settle(page: Page, id: string): Promise<void> {
  await page.keyboard.press("ControlOrMeta+s");
  await expect(page.getByText("Saved", { exact: true })).toBeVisible();
  await page.evaluate(() => (document.activeElement as HTMLElement | null)?.blur());
  await expect
    .poll(() => page.evaluate((i) => localStorage.getItem(`postapad:pending:${i}`), id))
    .toBeNull();
}

async function openHistory(page: Page) {
  await page.getByTestId("menu-notes").click();
  await page.getByRole("menuitem", { name: "Note history..." }).click();
  const dialog = page.getByTestId("history-dialog");
  await expect(dialog).toBeVisible();
  return dialog;
}

test("verify one note and all history, copy a receipt, catch a receipt that does not match", async ({
  page,
  context,
  browserName,
}) => {
  test.skip(browserName !== "chromium", "clipboard permissions are Chromium only");
  await context.grantPermissions(["clipboard-read", "clipboard-write"]);
  await open(page);

  // The switch is in Settings and off by default.
  await page.getByTestId("menu-file").click();
  await page.getByRole("menuitem", { name: "Settings..." }).click();
  const settings = page.getByTestId("settings-dialog");
  await openSettingsCategory(page, "history");
  const toggle = settings.getByTestId("settings-ledger");
  await expect(toggle).not.toBeChecked();
  await toggle.check();
  await expect
    .poll(async () =>
      JSON.parse((await page.evaluate(() => localStorage.getItem("postapad:settings")))!),
    )
    .toMatchObject({ tamperEvidentHistory: true });
  await page.keyboard.press("Escape");
  await expect(settings).toBeHidden();

  // A note with two snapshots.
  await page.getByTestId("new-note").click();
  await expect(content(page)).toHaveAttribute("contenteditable", "true");
  await expect.poll(async () => (await ids(page)).length).toBe(1);
  const id = (await ids(page))[0]!;
  await content(page).click();
  await page.keyboard.type("first line", { delay: 20 });
  await expect.poll(async () => body(await stored(page, id))).toBe("first line");
  await settle(page, id);

  let dialog = await openHistory(page);
  await dialog.getByTestId("history-snapshot").click();
  await expect(dialog.getByTestId("history-message")).toHaveText("Snapshot saved.");
  await dialog.getByTestId("history-close").click();
  await content(page).click();
  await page.keyboard.press("End");
  await page.keyboard.type(" and more", { delay: 20 });
  await expect.poll(async () => body(await stored(page, id))).toBe("first line and more");
  await settle(page, id);
  dialog = await openHistory(page);
  await dialog.getByTestId("history-snapshot").click();
  await expect(dialog.getByTestId("history-message")).toHaveText("Snapshot saved.");

  // Verify this note, then everything.
  const panel = dialog.getByTestId("ledger-panel");
  await expect(panel.getByTestId("ledger-status")).toContainText("On:");
  await panel.getByTestId("ledger-verify-note").click();
  await expect(panel.getByTestId("ledger-result")).toHaveAttribute("data-ok", "true");
  // Without a receipt from outside the device the check says what it could not compare, not "no tampering".
  await expect(panel.getByTestId("ledger-result")).toHaveAttribute("data-outside", "false");
  await expect(panel.getByTestId("ledger-result")).toContainText(
    "only checked against this device",
  );
  await expect(panel.getByTestId("ledger-result")).not.toContainText("No sign of tampering");
  await panel.getByTestId("ledger-verify-vault").click();
  await expect(panel.getByTestId("ledger-result")).toHaveAttribute("data-ok", "true");

  // The limits text is there.
  await panel.getByTestId("ledger-limits").locator("summary").click();
  await expect(panel.getByTestId("ledger-limits")).toContainText("clock");

  // Copy a receipt.
  await panel.getByTestId("ledger-copy").click();
  await expect(panel.getByTestId("ledger-message")).toContainText("Receipt copied");
  const receipt = await page.evaluate(() => navigator.clipboard.readText());
  expect(receipt).toMatch(/^postapad-ledger [0-9A-Z]{26} \d+ [0-9a-f]{64} \d{4}-\d\d-\d\dT/);

  // The receipt just copied agrees with the record.
  await panel.getByText("Check against receipts").click();
  await panel.getByTestId("ledger-receipts").fill(receipt);
  await panel.getByTestId("ledger-verify-vault").click();
  await expect(panel.getByTestId("ledger-result")).toHaveAttribute("data-ok", "true");
  await expect(panel.getByTestId("ledger-result")).toHaveAttribute("data-outside", "true");
  await expect(panel.getByTestId("ledger-result")).toContainText("No sign of tampering");
  await expect(panel.getByTestId("ledger-result")).toContainText("agrees with the 1 receipt");

  // A receipt of the same ledger and entry with another hash: the history is said not to match it.
  const parts = receipt.split(" ");
  parts[3] = "f".repeat(64);
  await panel.getByTestId("ledger-receipts").fill(parts.join(" "));
  await panel.getByTestId("ledger-verify-vault").click();
  const result = panel.getByTestId("ledger-result");
  await expect(result).toHaveAttribute("data-ok", "false");
  await expect(result).toContainText("does not match the record");
  await dialog.getByTestId("history-close").click();
});

test("the whole-vault view opens from the Notes menu", async ({ page, browserName }) => {
  test.skip(browserName !== "chromium", "same setup as the first test");
  await open(page);
  await page.getByTestId("menu-notes").click();
  await page.getByRole("menuitem", { name: "Verify history..." }).click();
  const dialog = page.getByTestId("history-dialog");
  await expect(dialog).toBeVisible();
  await expect(dialog.getByTestId("ledger-panel")).toBeVisible();
  await expect(dialog.getByTestId("ledger-verify-note")).toHaveCount(0);
  // No record yet on a fresh device: the buttons wait.
  await expect(dialog.getByTestId("ledger-verify-vault")).toBeDisabled();
});
