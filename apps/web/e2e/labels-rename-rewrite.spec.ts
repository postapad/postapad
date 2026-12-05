// Renaming a label definition offers to rewrite `[old]` and `~~[old]~~` in the notes; the choice survives a reload.
import { expect, test } from "./fixtures";
import type { Page } from "@playwright/test";

interface Hook {
  setBody(id: string, body: string): Promise<void>;
  ids(): string[];
  text(id: string): Promise<string>;
}
type G = { __postapadTest: Hook };

const ids = (page: Page) => page.evaluate(() => (globalThis as unknown as G).__postapadTest.ids());
const text = (page: Page, id: string) =>
  page.evaluate((i) => (globalThis as unknown as G).__postapadTest.text(i), id);

async function newNote(page: Page, body: string): Promise<string> {
  const known = new Set(await ids(page));
  await page.getByTestId("new-note").click();
  await expect.poll(async () => (await ids(page)).length).toBe(known.size + 1);
  const id = (await ids(page)).find((i) => !known.has(i))!;
  await page.evaluate(
    ([i, b]) => (globalThis as unknown as G).__postapadTest.setBody(i!, b!),
    [id, body],
  );
  return id;
}

async function openDialog(page: Page) {
  await page.getByRole("menuitem", { name: "Labels" }).click();
  await page.getByRole("menuitem", { name: /Edit label definitions/ }).click();
  const dialog = page.getByTestId("labels-dialog");
  await expect(dialog).toBeVisible();
  return dialog;
}

test("renaming a label rewrites it in the notes, keeps resolved labels struck through, and survives a reload", async ({
  page,
}) => {
  await page.goto("/");
  await page.waitForFunction(() => "__postapadTest" in globalThis);
  const a = await newNote(page, "[중요] 첫 줄\r\n~~[중요]~~ 둘째 `[중요]`\r\n");
  const b = await newNote(page, "```\n[중요]\n```\n[긴급] 그대로\n");

  const dialog = await openDialog(page);
  const name = dialog.getByTestId("label-name").first();
  await name.fill("핵심");
  await name.press("Enter");
  const offer = dialog.getByTestId("label-rename-offer");
  await expect(offer).toBeVisible();
  await expect(offer).toContainText("2");
  await expect(offer).toContainText("1");

  // Cancel changes nothing.
  await offer.getByTestId("label-rename-cancel").click();
  await expect(offer).toBeHidden();
  await expect(name).toHaveValue("중요");
  expect(await text(page, a)).toContain("[중요] 첫 줄");

  await name.fill("핵심");
  await name.press("Enter");
  await dialog.getByTestId("label-rename-rewrite").click();
  await expect(dialog.getByTestId("label-rename-result")).toBeVisible();
  await expect(name).toHaveValue("핵심");

  const afterA = await text(page, a);
  expect(afterA).toContain("[핵심] 첫 줄\r\n~~[핵심]~~ 둘째 `[중요]`\r\n");
  const afterB = await text(page, b);
  expect(afterB).toContain("```\n[중요]\n```\n[긴급] 그대로\n");

  await page.reload();
  await page.waitForFunction(() => "__postapadTest" in globalThis);
  expect(await text(page, a)).toBe(afterA);
  const again = await openDialog(page);
  await expect(again.getByTestId("label-name").first()).toHaveValue("핵심");
});

test("rename only keeps the notes as they are", async ({ page }) => {
  await page.goto("/");
  await page.waitForFunction(() => "__postapadTest" in globalThis);
  const a = await newNote(page, "[긴급] 할 일\n");
  const dialog = await openDialog(page);
  const name = dialog.getByTestId("label-name").nth(1);
  await name.fill("급함");
  await name.press("Enter");
  await dialog.getByTestId("label-rename-only").click();
  await expect(name).toHaveValue("급함");
  expect(await text(page, a)).toContain("[긴급] 할 일\n");
});
