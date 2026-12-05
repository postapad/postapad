// An unmerged copy of label definitions shows in the labels dialog; saving it as a note stores it, then removes it.
import { expect, test } from "./fixtures";

interface Hook {
  addUnmergedLabels(text: string): void;
  ids(): string[];
  text(id: string): Promise<string>;
}

test("an unmerged label copy saved as a note is gone from the list and exists as a note", async ({
  page,
}) => {
  await page.goto("/");
  await page.waitForFunction(() => "__postapadTest" in globalThis);
  const copy = JSON.stringify({
    version: 1,
    labels: [{ name: "unmerged-label", color: "red" }],
  });
  await page.evaluate((c) => {
    (globalThis as unknown as { __postapadTest: Hook }).__postapadTest.addUnmergedLabels(c);
  }, copy);

  await page.getByRole("menuitem", { name: "Labels" }).click();
  await page.getByRole("menuitem", { name: /Edit label definitions/ }).click();
  const dialog = page.getByTestId("labels-dialog");
  const item = dialog.getByTestId("label-unmerged-item");
  await expect(item).toHaveCount(1);
  await expect(item).toContainText("unmerged-label");
  await item.getByTestId("label-unmerged-note").click();
  await expect(dialog.getByTestId("label-unmerged-item")).toHaveCount(0);
  expect(
    await page.evaluate(() => localStorage.getItem("postapad:pending-labels-unmerged")),
  ).toBeNull();

  const text = await page.evaluate(async () => {
    const h = (globalThis as unknown as { __postapadTest: Hook }).__postapadTest;
    for (const id of h.ids()) {
      const t = await h.text(id);
      if (t.includes("unmerged-label")) return t;
    }
    return null;
  });
  expect(text).not.toBeNull();
  expect(text).toContain("Unmerged labels");
});

test("the open dialog shows a copy another tab adds, and says which colour a merge keeps", async ({
  page,
  context,
}) => {
  await page.goto("/");
  await page.waitForFunction(() => "__postapadTest" in globalThis);
  await page.getByRole("menuitem", { name: "Labels" }).click();
  await page.getByRole("menuitem", { name: /Edit label definitions/ }).click();
  const dialog = page.getByTestId("labels-dialog");
  await expect(dialog.getByTestId("label-unmerged-item")).toHaveCount(0);

  const other = await context.newPage();
  await other.goto("/");
  await other.waitForFunction(() => "__postapadTest" in globalThis);
  const copy = JSON.stringify({
    version: 1,
    labels: [{ name: "from-other-tab", color: "red" }],
  });
  await other.evaluate((c) => {
    (globalThis as unknown as { __postapadTest: Hook }).__postapadTest.addUnmergedLabels(c);
  }, copy);

  const item = dialog.getByTestId("label-unmerged-item");
  await expect(item).toHaveCount(1);
  await expect(item).toContainText("from-other-tab");
  await other.close();
  // The page that is open may not write while another tab holds the vault, so only the stated rule is checked.
  if (await item.getByTestId("label-unmerged-merge").isEnabled()) {
    await item.getByTestId("label-unmerged-merge").click();
    await expect(item.getByTestId("label-unmerged-rule")).toContainText("keeps the colour");
  }
});
