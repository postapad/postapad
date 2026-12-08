// Label definitions live with the vault: they survive a reload and travel in the export as
// `.postapad/labels.json` (docs/FORMAT.md 5.4).
import { expect, test } from "./fixtures";
import type { Page } from "@playwright/test";
import { readFile } from "node:fs/promises";
import { readZip } from "@postapad/core";

async function openDialog(page: Page) {
  await page.getByRole("menuitem", { name: "Labels" }).click();
  await page.getByRole("menuitem", { name: /Edit label definitions/ }).click();
  const dialog = page.getByTestId("labels-dialog");
  await expect(dialog).toBeVisible();
  return dialog;
}

interface VaultHook {
  vaultFile(name: string): Promise<{ text: string; rev: string } | null>;
}
const vaultFile = (page: Page) =>
  page.evaluate(() =>
    (globalThis as unknown as { __postapadTest: VaultHook }).__postapadTest.vaultFile(
      "labels.json",
    ),
  );

test.beforeEach(async ({ page }) => {
  await page.goto("/");
  await page.waitForFunction(() => "__postapadTest" in globalThis);
});

test("a defined label is still there after a reload and is exported as .postapad/labels.json", async ({
  page,
}) => {
  let dialog = await openDialog(page);
  await dialog.getByTestId("label-new-name").fill("나중에");
  await dialog.getByTestId("label-add").click();
  await expect(dialog.getByTestId("label-def")).toHaveCount(4);
  await dialog.getByTestId("label-color").nth(3).selectOption("green");
  await expect(dialog.getByTestId("label-color").nth(3)).toHaveValue("green");
  await page.keyboard.press("Escape");
  await expect(dialog).toBeHidden();
  // Label edits are written to the vault asynchronously (no pending mirror): wait for the last one.
  await expect.poll(async () => (await vaultFile(page))?.text ?? "").toContain('"green"');

  await page.reload();
  await page.waitForFunction(() => "__postapadTest" in globalThis);
  dialog = await openDialog(page);
  await expect(dialog.getByTestId("label-name")).toHaveCount(4);
  await expect(dialog.getByTestId("label-name").nth(3)).toHaveValue("나중에");
  await expect(dialog.getByTestId("label-color").nth(3)).toHaveValue("green");
  await page.keyboard.press("Escape");

  await page.getByRole("menuitem", { name: "File" }).click();
  const [dl] = await Promise.all([
    page.waitForEvent("download"),
    page.getByRole("menuitem", { name: /Export all/ }).click(),
  ]);
  const entries = readZip(new Uint8Array(await readFile((await dl.path())!)));
  const labels = entries.find((e) => e.name === ".postapad/labels.json");
  expect(labels).toBeDefined();
  const json = JSON.parse(new TextDecoder().decode(labels!.data)) as {
    version: number;
    labels: { name: string; color: string }[];
  };
  expect(json.version).toBe(1);
  expect(json.labels.map((l) => [l.name, l.color])).toEqual([
    ["중요", "red"],
    ["긴급", "orange"],
    ["확인", "blue"],
    ["나중에", "green"],
  ]);
});
const LEGACY = JSON.stringify({ labels: [{ name: "예전", color: "green" }] });

test("labels saved in the device settings are copied into the vault once, and the settings stay", async ({
  page,
}) => {
  expect(await vaultFile(page)).toBeNull(); // defaults alone are never written
  await page.evaluate((v) => localStorage.setItem("postapad:settings", v), LEGACY);
  await page.reload();
  await page.waitForFunction(() => "__postapadTest" in globalThis);
  await expect.poll(async () => (await vaultFile(page))?.text ?? "").toContain("예전");
  const first = (await vaultFile(page))!;
  expect(await page.evaluate(() => localStorage.getItem("postapad:settings"))).toContain("예전");
  await page.reload();
  await page.waitForFunction(() => "__postapadTest" in globalThis);
  await page.waitForTimeout(500);
  expect(await vaultFile(page)).toEqual(first); // not copied again
});

test("a second tab is not read-only; the legacy labels are copied once, whichever tab does it", async ({
  page,
  context,
}) => {
  await page.evaluate((v) => localStorage.setItem("postapad:settings", v), LEGACY);
  const second = await context.newPage();
  await second.goto("/");
  await second.waitForFunction(() => "__postapadTest" in globalThis);
  await expect(second.getByTestId("banner-other-tab")).toHaveCount(0);
  const dialog = await openDialog(second);
  await expect(dialog.getByTestId("label-name").first()).toHaveValue("예전");
  await expect.poll(async () => (await vaultFile(second))?.text ?? "").toContain("예전");
  await page.close();
  await expect.poll(async () => (await vaultFile(second))?.text ?? "").toContain("예전");
});

test("a label edit survives a reload made right after it", async ({ page }) => {
  const dialog = await openDialog(page);
  await dialog.getByTestId("label-new-name").fill("바로저장");
  await dialog.getByTestId("label-add").click();
  await expect(dialog.getByTestId("label-def")).toHaveCount(4);
  await page.evaluate(() => location.reload()); // at once: the vault write may not have finished
  await page.waitForFunction(() => "__postapadTest" in globalThis);
  const again = await openDialog(page);
  await expect(again.getByTestId("label-name")).toHaveCount(4);
  await expect(again.getByTestId("label-name").nth(3)).toHaveValue("바로저장");
});

test("label definitions left in the pending copy by a closed page are restored at the next start", async ({
  page,
}) => {
  const stored = await vaultFile(page);
  const text = JSON.stringify({
    version: 1,
    labels: [{ name: "복구됨", color: "green" }],
  });
  await page.evaluate(
    ([t, base]) =>
      localStorage.setItem("postapad:pending-labels", JSON.stringify({ text: t, base, at: 1 })),
    [text, stored?.rev ?? null] as const,
  );
  await page.reload();
  await page.waitForFunction(() => "__postapadTest" in globalThis);
  const dialog = await openDialog(page);
  await expect(dialog.getByTestId("label-name")).toHaveCount(1);
  await expect(dialog.getByTestId("label-name").first()).toHaveValue("복구됨");
  expect(await page.evaluate(() => localStorage.getItem("postapad:pending-labels"))).toBeNull();
  expect((await vaultFile(page))?.text).toContain("복구됨");
});
