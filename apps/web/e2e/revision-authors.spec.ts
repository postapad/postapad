// Revision authors in the history dialog: a chip per author in each snapshot row (coloured like live presence),
// the filter by author and the "Changed by" line above the diff. Snapshots with authors are saved through the
// browser-test hook (a live session's hub records them; nothing else writes authors yet).
import type { Page } from "@playwright/test";
import { expect, test } from "./fixtures";

interface Store {
  ids(): string[];
  text(id: string): Promise<string>;
}
interface Author {
  kind: "device" | "external" | "server";
  deviceId: string | null;
  name: string;
}
interface Revs {
  saveWithAuthors(noteId: string, authors: readonly Author[]): Promise<boolean>;
}
const stored = (page: Page, id: string) =>
  page.evaluate(
    (i) => (globalThis as unknown as { __postapadTest: Store }).__postapadTest.text(i),
    id,
  );
const ids = (page: Page) =>
  page.evaluate(() => (globalThis as unknown as { __postapadTest: Store }).__postapadTest.ids());
const content = (page: Page) => page.locator(".editor-host .cm-content");
const type = (page: Page, text: string) => page.keyboard.type(text, { delay: 20 });
const body = (full: string) => full.replace(/^---\r?\n[\s\S]*?\r?\n---\r?\n/, "");
const saveWithAuthors = (page: Page, id: string, authors: Author[]) =>
  page.evaluate(
    ([i, a]) =>
      (window as unknown as { __postapadRevisions: Revs }).__postapadRevisions.saveWithAuthors(
        i,
        a,
      ),
    [id, authors] as const,
  );

async function open(page: Page): Promise<void> {
  await page.addInitScript(() => {
    (window as unknown as { __postapadE2E: boolean }).__postapadE2E = true;
  });
  await page.goto("/");
  await page.waitForFunction(
    () =>
      "__postapadTest" in globalThis &&
      "__postapadEditor" in window &&
      "__postapadRevisions" in window,
  );
}
async function newNote(page: Page): Promise<string> {
  const before = await ids(page);
  await page.getByTestId("new-note").click();
  await expect(content(page)).toHaveAttribute("contenteditable", "true");
  await expect.poll(async () => (await ids(page)).length).toBe(before.length + 1);
  return (await ids(page)).find((i) => !before.includes(i))!;
}
/** Types a new line at the end, waits until it is stored and ends the edit session (its `updated` stamp too). */
async function addLine(page: Page, id: string, line: string, expected: string): Promise<void> {
  await content(page).click();
  await page.keyboard.press("ControlOrMeta+End");
  if (expected !== line) await page.keyboard.press("Enter");
  await type(page, line);
  await expect.poll(async () => body(await stored(page, id))).toBe(expected);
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

test("snapshot authors: chips, colours, the filter and the diff header", async ({ page }) => {
  await open(page);
  const id = await newNote(page);
  await addLine(page, id, "one", "one");
  expect(
    await saveWithAuthors(page, id, [{ kind: "device", deviceId: "dev-ann", name: "Ann" }]),
  ).toBe(true);
  await addLine(page, id, "two", "one\ntwo");
  expect(
    await saveWithAuthors(page, id, [
      { kind: "device", deviceId: "dev-bo", name: "Bo" },
      { kind: "external", deviceId: null, name: "" },
    ]),
  ).toBe(true);
  await addLine(page, id, "three", "one\ntwo\nthree");

  const dialog = await openHistory(page);
  // A snapshot saved here records no authors.
  await dialog.getByTestId("history-snapshot").click();
  await expect(dialog.getByTestId("history-message")).toHaveText("Snapshot saved.");
  const rows = dialog.locator("input[name=history-revision]");
  await expect(rows).toHaveCount(3);

  // Rows: newest (no authors), Bo + an edit from outside, Ann.
  const row = (i: number) =>
    dialog.locator(".history-item").filter({ has: page.getByTestId(`history-rev-${i}`) });
  await expect(row(0).getByTestId("history-author-chip")).toHaveCount(0);
  await expect(row(1).getByTestId("history-author-chip")).toHaveText(["Bo", "Outside Postapad"]);
  await expect(row(2).getByTestId("history-author-chip")).toHaveText(["Ann"]);

  // Colours: each device chip carries an author slot class; two people never share one here.
  const ann = row(2).getByTestId("history-author-chip");
  const bo = row(1).getByTestId("history-author-chip").first();
  const outside = row(1).getByTestId("history-author-chip").last();
  await expect(ann).toHaveClass(/\bauthor-[1-8]\b/);
  await expect(bo).toHaveClass(/\bauthor-[1-8]\b/);
  await expect(outside).toHaveClass(/\bauthor-chip--plain\b/);
  const border = (l: typeof ann) => l.evaluate((e) => getComputedStyle(e).borderTopColor);
  expect(await border(ann)).not.toBe(await border(bo));
  const slotClass = async (l: typeof ann) =>
    /\bauthor-[1-8]\b/.exec((await l.getAttribute("class")) ?? "")?.[0];
  const annSlot = await slotClass(ann);

  // The filter lists everyone who appears, plus "Everyone" (pressed).
  const filter = dialog.getByTestId("history-author-filter");
  await expect(filter.getByRole("button")).toHaveText([
    "Everyone",
    "Bo",
    "Outside Postapad",
    "Ann",
  ]);
  await expect(dialog.getByTestId("history-author-all")).toHaveAttribute("aria-pressed", "true");
  // Same colour in the filter as in the rows.
  await expect(filter.getByRole("button", { name: "Ann", exact: true })).toHaveClass(
    new RegExp(`\\b${annSlot}\\b`),
  );

  // Filter by Ann: only her snapshot is listed, and it becomes the chosen one.
  await filter.getByRole("button", { name: "Ann", exact: true }).click();
  await expect(filter.getByRole("button", { name: "Ann", exact: true })).toHaveAttribute(
    "aria-pressed",
    "true",
  );
  await expect(rows).toHaveCount(1);
  await expect(dialog.getByTestId("history-rev-2")).toBeChecked();

  // Against the current note, the changes since her snapshot are Bo's, the outside edit's and unrecorded ones.
  const by = dialog.getByTestId("history-diff-authors");
  await expect(by.getByTestId("history-author-chip")).toHaveText(["Bo", "Outside Postapad"]);
  await expect(by).toContainText("Changed by");
  await expect(by).toContainText("and changes with no recorded author");
  // Against the snapshot before it (none: the whole text is new), the changes are hers.
  await dialog.getByTestId("history-compare").selectOption("previous");
  await expect(by.getByTestId("history-author-chip")).toHaveText(["Ann"]);
  await expect(by).not.toContainText("no recorded author");

  // Picking Ann again shows everyone; Bo's snapshot against the one before it names Bo and the outside edit.
  await filter.getByRole("button", { name: "Ann", exact: true }).click();
  await expect(dialog.getByTestId("history-author-all")).toHaveAttribute("aria-pressed", "true");
  await expect(rows).toHaveCount(3);
  await dialog.getByTestId("history-rev-1").check();
  await expect(by.getByTestId("history-author-chip")).toHaveText(["Bo", "Outside Postapad"]);
  // The newest snapshot records nobody: no author line.
  await dialog.getByTestId("history-rev-0").check();
  await expect(dialog.getByTestId("history-diff")).toBeVisible();
  await expect(by).toHaveCount(0);

  // Saving a snapshot while filtering shows everyone again, so a new snapshot is never hidden.
  await filter.getByRole("button", { name: "Bo", exact: true }).click();
  await expect(rows).toHaveCount(1);
  await dialog.getByTestId("history-snapshot").click();
  await expect(dialog.getByTestId("history-message")).toContainText("nothing new");
  await expect(dialog.getByTestId("history-author-all")).toHaveAttribute("aria-pressed", "true");
  await expect(rows).toHaveCount(3);
  await dialog.getByTestId("history-close").click();
  await expect(dialog).toBeHidden();
});

test("a history without recorded authors shows no author filter or chips", async ({ page }) => {
  await open(page);
  const id = await newNote(page);
  await addLine(page, id, "only", "only");
  const dialog = await openHistory(page);
  await dialog.getByTestId("history-snapshot").click();
  await expect(dialog.locator("input[name=history-revision]")).toHaveCount(1);
  await expect(dialog.getByTestId("history-author-filter")).toHaveCount(0);
  await expect(dialog.getByTestId("history-author-chip")).toHaveCount(0);
  await dialog.getByTestId("history-close").click();
});
