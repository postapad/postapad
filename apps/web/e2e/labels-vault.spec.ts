// Label definitions live with the vault: they survive a reload and travel in the export as
// `.postapad/labels.json` (docs/FORMAT.md 5.4).
import { expect, test } from "./fixtures";
import type { Page } from "@playwright/test";
import { readFile } from "node:fs/promises";
import { readZip } from "../src/io/zip";

async function openDialog(page: Page) {
  await page.getByRole("menuitem", { name: "Labels" }).click();
  await page.getByRole("menuitem", { name: /Edit label definitions/ }).click();
  const dialog = page.getByTestId("labels-dialog");
  await expect(dialog).toBeVisible();
  return dialog;
}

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
