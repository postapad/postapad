import type { Page } from "@playwright/test";
import { expect, stampsOff, test } from "./fixtures";
import { openSettingsCategory } from "./support/settings";

// End-to-end flows of the notes dashboard: opening, tabs, sort, filters, export, bulk actions with Undo, keyboard,
// the IME guard, open on start, the revision-dependent edits column and the phone layout.

type Hook = {
  setBody(id: string, body: string): Promise<void>;
  pin(id: string, pinned: boolean): Promise<void>;
  createInGroup(group: string, title: string): Promise<string>;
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

async function start(page: Page, settings: Record<string, unknown> = {}): Promise<void> {
  await stampsOff(page);
  await page.addInitScript((s) => {
    (window as unknown as { __postapadE2E: boolean }).__postapadE2E = true;
    if (Object.keys(s).length === 0) return;
    const key = "postapad:settings";
    const cur = JSON.parse(localStorage.getItem(key) ?? "{}") as Record<string, unknown>;
    localStorage.setItem(key, JSON.stringify({ ...cur, ...s }));
  }, settings);
  await page.goto("/");
  await page.waitForFunction(() => "__postapadTest" in globalThis);
}

const rows = (page: Page) => page.getByTestId("dash-row");
const titles = (page: Page) => rows(page).getByTestId("dash-open").allTextContents();
const pinned = (page: Page) => page.locator('[data-testid=dash-pin][data-pinned="true"]');
const undo = (page: Page) =>
  page.getByTestId("toast").getByRole("button", { name: "Undo" }).click();

async function seedThree(page: Page): Promise<void> {
  await newNote(page, "Alpha\n[중요] first\n");
  await newNote(page, "Beta\nplain\n");
  await newNote(page, "Gamma\nplain\n");
}

test("opens from the view bar and from the command palette, and closes with Escape", async ({
  page,
}) => {
  await start(page);
  await seedThree(page);
  await page.getByTestId("open-dashboard").click();
  await expect(page.getByTestId("views-pane")).toHaveAttribute("data-expanded", "true");
  await expect(rows(page)).toHaveCount(3);
  await page.getByTestId("dash-scroll").focus();
  await page.keyboard.press("Escape");
  await expect(page.getByTestId("dashboard")).toHaveCount(0);

  await page.keyboard.press("Control+Shift+P");
  await page.getByRole("dialog").getByRole("combobox").fill("notes dashboard");
  await page.keyboard.press("Enter");
  await expect(page.getByTestId("dashboard")).toBeVisible();
  await expect(rows(page)).toHaveCount(3);
});

test("tabs, sort flips, label and group filters, and new note takes the filter", async ({
  page,
}) => {
  await start(page);
  await seedThree(page);
  const g = await hook(page, (h) => h.createInGroup("Work", "Delta"));
  expect(g).toBeTruthy();
  const ids = await hook(page, (h) => h.ids());
  await hook(page, (h, a) => h.pin(a[0]!, true), [ids[1]!]);
  await page.getByTestId("open-dashboard").click();
  await expect(rows(page)).toHaveCount(4);

  // Tabs.
  await page.getByTestId("dash-tab-pinned").click();
  await expect(rows(page)).toHaveCount(1);
  await page.getByTestId("dash-tab-archived").click();
  await expect(rows(page)).toHaveCount(0);
  await page.getByTestId("dash-tab-all").click();
  await expect(rows(page)).toHaveCount(4);

  // Sort: the name header flips the direction.
  await page.getByTestId("dash-head-name").click();
  const first = await titles(page);
  await page.getByTestId("dash-head-name").click();
  expect(await titles(page)).toEqual([...first].reverse());

  // Group filter.
  await page.getByTestId("dash-group").click();
  await page.getByTestId("dash-group-menu").getByRole("menuitemcheckbox", { name: /Work/ }).click();
  await expect(rows(page)).toHaveCount(1);
  await expect(rows(page)).toContainText("Delta");
  await page.getByTestId("dash-group").click();
  await page
    .getByTestId("dash-group-menu")
    .getByRole("menuitemcheckbox", { name: "All groups" })
    .click();
  await expect(rows(page)).toHaveCount(4);

  // Label filter, then New note carries the label.
  await page.getByTestId("dash-label").click();
  await page.getByTestId("dash-label-menu").getByRole("menuitemcheckbox", { name: "중요" }).click();
  await expect(rows(page)).toHaveCount(1);
  await page.getByTestId("dash-new").click();
  await expect(page.getByTestId("dashboard")).toHaveCount(0);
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

test("export downloads a zip with only the selected notes", async ({ page }) => {
  await start(page);
  await seedThree(page);
  await page.addInitScript(() => {
    (window as unknown as { showSaveFilePicker?: unknown }).showSaveFilePicker = undefined;
  });
  await page.evaluate(() => {
    (window as unknown as { showSaveFilePicker?: unknown }).showSaveFilePicker = undefined;
  });
  await page.getByTestId("open-dashboard").click();
  await page.getByTestId("dash-select").nth(0).check();
  await page.getByTestId("dash-select").nth(1).check();
  const [dl] = await Promise.all([
    page.waitForEvent("download"),
    page.getByTestId("dash-export").click(),
  ]);
  expect(dl.suggestedFilename()).toMatch(/\.zip$/);
  const stream = await dl.createReadStream();
  const chunks: Buffer[] = [];
  for await (const c of stream) chunks.push(c as Buffer);
  const zip = Buffer.concat(chunks);
  const total = zip.readUInt16LE(zip.length - 22 + 10); // end of central directory: total entries
  expect(total).toBe(3); // two notes plus the labels file
});

test("bulk archive, move, add label and trash each undo", async ({ page }) => {
  await start(page);
  await seedThree(page);
  await hook(page, (h) => h.createInGroup("Work", "Delta"));
  await page.getByTestId("open-dashboard").click();
  await expect(rows(page)).toHaveCount(4);

  // Archive.
  await page.getByTestId("dash-select").nth(0).check();
  await page.getByTestId("dash-bulk-archive").click();
  await expect(rows(page)).toHaveCount(3);
  await expect(page.getByTestId("toast")).toContainText("Archived");
  await undo(page);
  await expect(rows(page)).toHaveCount(4);

  // Move to group.
  await rows(page).filter({ hasText: "Alpha" }).getByTestId("dash-select").check();
  await page.getByTestId("dash-bulk-move").click();
  await page.getByTestId("dash-bulk-move-item").filter({ hasText: "Work" }).click();
  await expect(page.locator(".dash-path", { hasText: "Work" })).toHaveCount(2);
  await undo(page);
  await expect(page.locator(".dash-path", { hasText: "Work" })).toHaveCount(1);

  // Add label.
  await rows(page).filter({ hasText: "Beta" }).getByTestId("dash-select").check();
  await page.getByTestId("dash-bulk-label").click();
  await page.getByTestId("dash-bulk-label-item").filter({ hasText: "중요" }).click();
  await expect(page.locator(".dash-chip-name", { hasText: "중요" })).toHaveCount(2);
  await undo(page);
  await expect(page.locator(".dash-chip-name", { hasText: "중요" })).toHaveCount(1);

  // Trash.
  await page.getByTestId("dash-select-all").check();
  await page.getByTestId("dash-bulk-trash").click();
  await expect(rows(page)).toHaveCount(0);
  await undo(page);
  await expect(rows(page)).toHaveCount(4);
});

test("keyboard: A archives and Delete trashes the cursor row, each with Undo", async ({ page }) => {
  await start(page);
  await seedThree(page);
  await page.getByTestId("open-dashboard").click();
  await page.getByTestId("dash-scroll").focus();
  await page.keyboard.press("a");
  await expect(rows(page)).toHaveCount(2);
  await undo(page);
  await expect(rows(page)).toHaveCount(3);
  await page.getByTestId("dash-scroll").focus();
  await page.keyboard.press("Delete");
  await expect(rows(page)).toHaveCount(2);
  await undo(page);
  await expect(rows(page)).toHaveCount(3);
});

test("IME guard: S, A and Delete do nothing while composing", async ({ page, browserName }) => {
  await start(page);
  await seedThree(page);
  await page.getByTestId("open-dashboard").click();
  const scroll = page.getByTestId("dash-scroll");
  await scroll.focus();
  await page.getByTestId("dash-select").nth(0).check();
  await scroll.focus();

  // A composing key press as the browser reports it: isComposing, or the 229 "Process" key.
  type Press = { key: string; isComposing?: boolean; keyCode?: number };
  const fire = (init: Press) =>
    scroll.evaluate((el: HTMLElement, i: Press) => {
      el.dispatchEvent(new KeyboardEvent("keydown", { bubbles: true, cancelable: true, ...i }));
    }, init);
  for (const key of ["s", "a", "Delete"]) {
    await fire({ key, isComposing: true });
    await fire({ key, keyCode: 229 });
  }
  await fire({ key: "Process", keyCode: 229 });
  await expect(rows(page)).toHaveCount(3);
  await expect(pinned(page)).toHaveCount(0);

  if (browserName === "chromium") {
    // A real composition in the search box (CDP) never reaches the table's keys.
    const client = await page.context().newCDPSession(page);
    await page.keyboard.press("Control+Shift+P");
    const search = page.getByRole("dialog").getByRole("combobox");
    await search.focus();
    await client.send("Input.imeSetComposition", {
      text: "ㅅ",
      selectionStart: 1,
      selectionEnd: 1,
    });
    await client.send("Input.imeSetComposition", {
      text: "소",
      selectionStart: 1,
      selectionEnd: 1,
    });
    await client.send("Input.insertText", { text: "소" });
    await expect(search).toHaveValue(">소"); // the command palette opens with ">" typed
    await expect(pinned(page)).toHaveCount(0);

    // Outside composition the same key works.
    await page.keyboard.press("Escape");
    await expect(page.getByRole("dialog")).toHaveCount(0);
    await expect(page.getByTestId("dashboard")).toBeVisible();
  }
  await scroll.focus();
  await page.keyboard.press("s");
  await expect(pinned(page)).toHaveCount(1);
});

test("open on start shows the dashboard expanded", async ({ page }) => {
  await start(page, { dashboardOnStart: true });
  await expect(page.getByTestId("dashboard")).toBeVisible();
  await expect(page.getByTestId("views-pane")).toHaveAttribute("data-expanded", "true");
});

test("toggling revision history while the dashboard is open updates the Edits sort and column", async ({
  page,
}) => {
  await start(page);
  await newNote(page, "Alpha\nbody\n");
  await page.getByTestId("open-dashboard").click();
  await page.getByTestId("dash-sort").click();
  await expect(page.getByRole("menuitemcheckbox", { name: "Edits" })).toBeDisabled();
  await page.keyboard.press("Escape");
  await page.getByTestId("dash-foot-settings").click();
  const dialog = page.getByTestId("settings-dialog");
  await expect(dialog).toBeVisible();
  await openSettingsCategory(page, "history");
  await dialog.getByLabel(/revision history/i).check();
  await dialog.getByRole("button", { name: "Close" }).click();
  await expect(dialog).toBeHidden();
  await page.getByTestId("dash-sort").click();
  await expect(page.getByRole("menuitemcheckbox", { name: "Edits" })).toBeEnabled();
});

test("the weekly goal can be set and removed", async ({ page }) => {
  await start(page);
  await newNote(page, "Goal\nbody\n");
  await page.getByTestId("open-dashboard").click();
  await page.getByTestId("dash-goal-set").click();
  await page.getByTestId("dash-goal-field").fill("3");
  await page.getByTestId("dash-goal-field").press("Enter");
  await expect(page.getByTestId("dash-goal")).toBeVisible();
  await page.getByTestId("dash-goal-clear").click();
  await expect(page.getByTestId("dash-goal")).toHaveCount(0);
});

test.describe("phone width", () => {
  test.use({ viewport: { width: 390, height: 844 } });
  test("the card list shows the real checkbox and bulk bar", async ({ page }) => {
    await start(page);
    await seedThree(page);
    if (await page.getByTestId("sidebar").isVisible())
      await page.getByTestId("sidebar-toggle").click();
    const tab = page.getByTestId("open-dashboard");
    if (await tab.isVisible()) await tab.click();
    else {
      await page.getByTestId("viewbar-more").click();
      await page.locator(".viewbar-menu [role=menuitem]", { hasText: "Dashboard" }).click();
    }
    await expect(page.getByTestId("dash-card")).toHaveCount(3);
    await page.getByTestId("dash-select").first().check();
    await expect(page.getByTestId("dash-bulk-count")).toHaveText("1 selected");
    await page.getByTestId("dash-bulk-pin").click();
    await expect(pinned(page)).toHaveCount(1);
  });
});

test("double-clicking anywhere on a row opens the note; single click and checkbox do not", async ({
  page,
}) => {
  await start(page);
  await seedThree(page);
  await page.getByTestId("open-dashboard").click();
  await expect(rows(page)).toHaveCount(3);

  const row = rows(page).nth(1);
  await row.locator(".dash-col-updated").click();
  await row.getByTestId("dash-select").dblclick();
  await expect(page.getByTestId("dashboard")).toBeVisible();

  await row.locator(".dash-col-updated").dblclick();
  await expect(page.getByTestId("dashboard")).toHaveCount(0);
});
