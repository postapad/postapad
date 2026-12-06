import type { Page } from "@playwright/test";
import { expect, stampsOff, test } from "./fixtures";

// Smoke test of the notes dashboard: opens from the view bar (full pane), tabs, label filter, New note.
// The full dashboard coverage lives in dashboard.spec.ts.

type Hook = {
  setBody(id: string, body: string): Promise<void>;
  pin(id: string, pinned: boolean): Promise<void>;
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

async function newNote(page: Page, body: string): Promise<string> {
  const before = await page.locator("[data-testid=note-row]").count();
  await page.getByTestId("new-note").click();
  await expect(page.getByTestId("note-row")).toHaveCount(before + 1);
  const ids = await hook(page, (h) => h.ids());
  const id = ids[ids.length - 1]!;
  await hook(page, (h, a) => h.setBody(a[0]!, a[1]!), [id, body]);
  return id;
}

test.beforeEach(async ({ page }) => {
  await stampsOff(page);
  await page.addInitScript(() => {
    (window as unknown as { __postapadE2E: boolean }).__postapadE2E = true;
  });
  await page.goto("/");
  await page.waitForFunction(() => "__postapadTest" in globalThis);
});

test("dashboard opens full pane, switches tabs, filters by label and creates a note with it", async ({
  page,
}) => {
  await newNote(page, "Alpha\n[중요] first\n");
  const b = await newNote(page, "Beta\nplain\n");
  await hook(page, (h, a) => h.pin(a[0]!, true), [b]);

  await page.getByTestId("open-dashboard").click();
  await expect(page.getByTestId("views-pane")).toHaveAttribute("data-expanded", "true");
  await expect(page.getByTestId("dashboard")).toBeVisible();
  await expect(page.getByTestId("dash-row")).toHaveCount(2);

  await page.getByTestId("dash-tab-pinned").click();
  await expect(page.getByTestId("dash-tab-pinned")).toHaveAttribute("aria-selected", "true");
  await expect(page.getByTestId("dash-row")).toHaveCount(1);
  await expect(page.getByTestId("dash-row")).toContainText("Beta");
  await page.getByTestId("dash-tab-all").click();

  await page.getByTestId("dash-label").click();
  await page.getByTestId("dash-label-menu").getByRole("menuitemcheckbox", { name: "중요" }).click();
  await expect(page.getByTestId("dash-row")).toHaveCount(1);
  await expect(page.getByTestId("dash-row")).toContainText("Alpha");

  await page.getByTestId("dash-new").click();
  // The new note opens in the editor and carries the filtered label.
  await expect(page.getByTestId("dashboard")).toHaveCount(0);
  await expect(page.getByTestId("note-row")).toHaveCount(3);
  await expect
    .poll(() =>
      page.evaluate(() =>
        (
          window as unknown as { __postapadEditor: { getValue(): string } }
        ).__postapadEditor.getValue(),
      ),
    )
    .toContain("[중요]");
});
