import { expect, stampsOff, test } from "./fixtures";
import type { Page } from "@playwright/test";

type Hook = {
  setBody(id: string, body: string): Promise<void>;
  ids(): string[];
  text(id: string): Promise<string>;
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

test("labels roll-up shows open and resolved labels across notes and writes back", async ({
  page,
}) => {
  const a = await newNote(page, "Alpha\r\n- [ ] 보고서 [중요]\r\n");
  const b = await newNote(page, "Beta\n~~[중요]~~ 끝난 일\n[긴급] 지금\n");
  await page.getByTestId("open-labels").click();
  const group = page.locator("[data-testid=label-group][data-label=중요]");
  await expect(group.getByTestId("label-row")).toHaveCount(2);
  await expect(group.locator("[data-resolved]")).toHaveCount(1);
  await expect(
    page.locator("[data-testid=label-group][data-label=긴급]").getByTestId("label-row"),
  ).toHaveCount(1);

  const before = await hook(page, (h, x) => h.text(x[0]!), [a]);
  await group
    .getByTestId("label-row")
    .filter({ hasText: "보고서" })
    .getByTestId("label-toggle")
    .click();
  await expect
    .poll(() => hook(page, (h, x) => h.text(x[0]!), [a]))
    .toBe(before.replace("[중요]", "~~[중요]~~"));
  await expect(group.locator("[data-resolved]")).toHaveCount(2);

  // Unresolve in the other note.
  const beforeB = await hook(page, (h, x) => h.text(x[0]!), [b]);
  await group
    .getByTestId("label-row")
    .filter({ hasText: "끝난 일" })
    .getByTestId("label-toggle")
    .click();
  await expect
    .poll(() => hook(page, (h, x) => h.text(x[0]!), [b]))
    .toBe(beforeB.replace("~~[중요]~~", "[중요]"));

  // Clicking the note title selects it and closes the view.
  await group.getByTestId("views-note").first().click();
  await expect(page.getByTestId("views-pane")).toHaveCount(0);
});

test("checkbox roll-up toggles write back byte-exactly and filter by label", async ({ page }) => {
  const a = await newNote(page, "Alpha\r\n- [ ] 첫째 [중요]\r\n- [x] 둘째\r\n");
  await newNote(page, "Beta\n* [ ] third\n");
  await page.getByTestId("open-checkboxes").click();
  await expect(page.getByTestId("check-open").getByTestId("check-row")).toHaveCount(2);
  await expect(page.getByTestId("check-done").getByTestId("check-row")).toHaveCount(1);

  await page.getByTestId("check-filter-label").selectOption("중요");
  await expect(page.getByTestId("check-open").getByTestId("check-row")).toHaveCount(1);
  await expect(page.getByTestId("check-done").getByTestId("check-row")).toHaveCount(0);

  const before = await hook(page, (h, x) => h.text(x[0]!), [a]);
  await page.getByTestId("check-open").getByTestId("check-toggle").click();
  await expect
    .poll(() => hook(page, (h, x) => h.text(x[0]!), [a]))
    .toBe(before.replace("- [ ] 첫째", "- [x] 첫째"));
  await expect(page.getByTestId("check-done").getByTestId("check-row")).toHaveCount(1);
});

test("clicking a roll-up item opens the note with the caret on that line", async ({ page }) => {
  await newNote(page, "Alpha\nline two\n- [ ] 셋째 줄 할 일 [중요]\nlast\n");
  await newNote(page, "Beta\nother\n");
  for (const view of ["open-labels", "open-checkboxes"]) {
    await page.getByTestId(view).click();
    await page.getByTestId("views-note").filter({ hasText: "Alpha" }).first().click();
    await expect(page.getByTestId("views-pane")).toHaveCount(0);
    await page.waitForFunction(() => "__postapadEditor" in globalThis);
    const start = "Alpha\nline two\n".length; // body offset of the third line
    await expect
      .poll(() =>
        page.evaluate(
          () =>
            (
              globalThis as unknown as { __postapadEditor: { getSelection(): { from: number } } }
            ).__postapadEditor.getSelection().from,
        ),
      )
      .toBe(start);
    // Switch away so the next round opens it from another note.
    await page.getByTestId("note-row").filter({ hasText: "Beta" }).first().click();
  }
});

test("hide resolved hides resolved labels and checked checkboxes and is remembered", async ({
  page,
}) => {
  await newNote(page, "Alpha\n~~[중요]~~ 끝\n[중요] 진행\n- [x] 완료\n- [ ] 미완\n");
  await page.getByTestId("open-labels").click();
  const group = page.locator("[data-testid=label-group][data-label=중요]");
  await expect(group.getByTestId("label-row")).toHaveCount(2);
  await page.getByTestId("views-hide-resolved").check();
  await expect(group.getByTestId("label-row")).toHaveCount(1);
  await page.getByTestId("views-tab-checkboxes").click();
  await expect(page.getByTestId("views-hide-resolved")).toBeChecked();
  await expect(page.getByTestId("check-done")).toHaveCount(0);
  await expect(page.getByTestId("check-open").getByTestId("check-row")).toHaveCount(1);
  await page.reload();
  await page.waitForFunction(() => "__postapadTest" in globalThis);
  await page.getByTestId("open-checkboxes").click();
  await expect(page.getByTestId("views-hide-resolved")).toBeChecked();
  await expect(page.getByTestId("check-done")).toHaveCount(0);
  await page.getByTestId("views-hide-resolved").uncheck();
  await expect(page.getByTestId("check-done").getByTestId("check-row")).toHaveCount(1);
});
