import type { Page } from "@playwright/test";
import { expect, stampsOff, test } from "./fixtures";

// Dashboard selection: checkboxes, select all, bulk pin with one Undo, keyboard cursor, Space, Escape, S.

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
  const known = await hook(page, (h) => h.ids());
  await page.getByTestId("new-note").click();
  // The new note is the id that was not there before (not "the last one"), once the store lists it.
  await expect.poll(async () => (await hook(page, (h) => h.ids())).length).toBe(known.length + 1);
  const created = (await hook(page, (h) => h.ids())).find((i) => !known.includes(i))!;
  await expect(page.getByTestId("note-row")).toHaveCount(known.length + 1);
  await hook(page, (h, a) => h.setBody(a[0]!, a[1]!), [created, body]);
}

test.beforeEach(async ({ page }) => {
  await stampsOff(page);
  await page.addInitScript(() => {
    (window as unknown as { __postapadE2E: boolean }).__postapadE2E = true;
  });
  await page.goto("/");
  await page.waitForFunction(() => "__postapadTest" in globalThis);
  for (const name of ["Alpha", "Beta", "Gamma"]) await newNote(page, `${name}\nbody\n`);
  await page.getByTestId("open-dashboard").click();
  await expect(page.getByTestId("dash-row")).toHaveCount(3);
});

const pinned = (page: Page) => page.locator('[data-testid=dash-pin][data-pinned="true"]');

test("select rows, bulk pin, Undo, select all and clear", async ({ page }) => {
  const boxes = page.getByTestId("dash-select");
  await expect(page.getByTestId("dash-bulk")).toHaveCount(0);

  await boxes.nth(0).check();
  await boxes.nth(1).check();
  await expect(page.getByTestId("dash-bulk-count")).toHaveText("2 selected");
  await expect(page.getByTestId("dash-select-all")).toHaveJSProperty("indeterminate", true);

  await page.getByTestId("dash-bulk-pin").click();
  await expect(pinned(page)).toHaveCount(2);
  await expect(page.getByTestId("toast")).toContainText("Pinned 2 notes");
  await expect(page.getByTestId("dash-bulk-pin")).toHaveText("Unpin");

  await page.getByTestId("toast").getByRole("button", { name: "Undo" }).click();
  await expect(pinned(page)).toHaveCount(0);

  await page.getByTestId("dash-select-all").check();
  await expect(page.getByTestId("dash-bulk-count")).toHaveText("3 selected");
  await page.getByTestId("dash-bulk-clear").click();
  await expect(page.getByTestId("dash-bulk")).toHaveCount(0);
});

test("bulk trash is one toast and one Undo", async ({ page }) => {
  await page.getByTestId("dash-select-all").check();
  await page.getByTestId("dash-bulk-trash").click();
  await expect(page.getByTestId("dash-row")).toHaveCount(0);
  await expect(page.getByTestId("toast")).toContainText("Moved 3 notes to trash");
  await page.getByTestId("toast").getByRole("button", { name: "Undo" }).click();
  await expect(page.getByTestId("dash-row")).toHaveCount(3);
});

test("keyboard: arrows, Space, Shift+arrow, Escape keeps the view, S pins", async ({ page }) => {
  const scroll = page.getByTestId("dash-scroll");
  const cursorRow = page.locator('[data-testid=dash-row][data-cursor="true"]');
  await scroll.focus();
  const first = await cursorRow.getAttribute("data-id");
  await page.keyboard.press("ArrowDown");
  await expect(cursorRow).not.toHaveAttribute("data-id", first!);

  await page.keyboard.press("Space");
  await expect(page.getByTestId("dash-bulk-count")).toHaveText("1 selected");
  await page.keyboard.press("Shift+ArrowDown");
  await expect(page.getByTestId("dash-bulk-count")).toHaveText("2 selected");

  await page.keyboard.press("s");
  await expect(pinned(page)).toHaveCount(2);
  // The bulk run is over once its toast shows; a key pressed before that is ignored (the runs are serial).
  await expect(page.getByTestId("toast")).toContainText("Pinned 2 notes");

  await page.keyboard.press("Escape");
  await expect(page.getByTestId("dash-bulk")).toHaveCount(0);
  await expect(page.getByTestId("dashboard")).toBeVisible();

  // Nothing selected: S pins the cursor row only.
  await page.keyboard.press("Home");
  await page.keyboard.press("s");
  await expect.poll(() => pinned(page).count()).not.toBe(2);

  await page.keyboard.press("Escape"); // no selection: the pane closes
  await expect(page.getByTestId("dashboard")).toHaveCount(0);
});

test("Escape with a row checkbox focused clears the selection, then closes the view", async ({
  page,
}) => {
  const box = page.getByTestId("dash-select").first();
  await box.check();
  await expect(page.getByTestId("dash-bulk")).toBeVisible();
  await box.focus();
  await page.keyboard.press("ArrowDown"); // table keys work from the checkbox
  await page.keyboard.press("Escape");
  await expect(page.getByTestId("dash-bulk")).toHaveCount(0);
  await expect(page.getByTestId("dashboard")).toBeVisible();
  await box.focus();
  await page.keyboard.press("Escape");
  await expect(page.getByTestId("dashboard")).toHaveCount(0);
});
