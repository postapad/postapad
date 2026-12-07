import type { Page } from "@playwright/test";
import { expect, stampsOff, test } from "./fixtures";

// Only defined labels are labels: made-up AI-style bracket text never reaches the dashboard chips, and bracket
// words can be promoted to labels from the Labels dialog.

type Hook = {
  setBody(id: string, body: string): Promise<void>;
  ids(): string[];
};
const hook = <T>(page: Page, fn: (h: Hook, a: string[]) => Promise<T> | T, args: string[] = []) =>
  page.evaluate(
    ([src, a]) =>
      new Function("h", "a", `return (${src})(h, a)`)(
        (globalThis as unknown as { __postapadTest: Hook }).__postapadTest,
        a,
      ) as Promise<T>,
    [fn.toString(), args] as [string, string[]],
  );

async function newNote(page: Page, body: string): Promise<void> {
  const before = await page.locator("[data-testid=note-row]").count();
  await page.getByTestId("new-note").click();
  await expect(page.getByTestId("note-row")).toHaveCount(before + 1);
  const ids = await hook(page, (h) => h.ids());
  await hook(page, (h, a) => h.setBody(a[0]!, a[1]!), [ids[ids.length - 1]!, body]);
}

test("undefined bracket text is not a dashboard chip until it is made a label", async ({
  page,
}) => {
  await stampsOff(page);
  await page.addInitScript(() => {
    (window as unknown as { __postapadE2E: boolean }).__postapadE2E = true;
  });
  await page.goto("/");
  await page.waitForFunction(() => "__postapadTest" in globalThis);
  const pasted = Array.from({ length: 20 }, (_, i) => `[phrase ${i}]`).join(" ");
  await newNote(page, `Alpha\n[zebra] [중요] \`[inline]\` \\[esc] [중요](u) ${pasted}\n`);
  await newNote(page, "Beta\n[zebra] plain\n");
  await page.getByTestId("open-dashboard").click();
  await expect(page.getByTestId("dash-row")).toHaveCount(2);
  const chips = page.locator(".dash-chip-name");
  await expect(chips).toHaveText(["중요"]);

  await page.getByRole("menuitem", { name: "Labels" }).click();
  await page.getByRole("menuitem", { name: /Edit label definitions/ }).click();
  const dialog = page.getByTestId("labels-dialog");
  await dialog.getByTestId("label-bracket-toggle").click();
  const word = dialog.getByTestId("label-bracket-word").filter({ hasText: "[zebra]" });
  await expect(word).toHaveCount(1);
  await expect(dialog.getByTestId("label-bracket-word").filter({ hasText: "phrase" })).toHaveCount(
    0,
  );
  await word.getByTestId("label-bracket-make").click();
  await expect(dialog.getByTestId("label-bracket-word")).toHaveCount(0);
  await dialog.getByRole("button", { name: "Close" }).click();
  await expect(chips.filter({ hasText: "zebra" })).toHaveCount(2);

  // Removing the definition hides the chips again, without reindexing.
  await page.getByRole("menuitem", { name: "Labels" }).click();
  await page.getByRole("menuitem", { name: /Edit label definitions/ }).click();
  const defs = dialog.getByTestId("label-def").last(); // the new label is last
  await defs.getByTestId("label-remove").click();
  await dialog.getByRole("button", { name: "Close" }).click();
  await expect(chips.filter({ hasText: "zebra" })).toHaveCount(0);
});
