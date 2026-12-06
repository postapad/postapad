// Local revision history: manual snapshot, diff, restore as new revisions, automatic idle snapshots, the settings
// switch and a read-only second tab.
import type { Page } from "@playwright/test";
import { expect, test } from "./fixtures";

/** The pending mirror entry of note `id` (a page's own entry is keyed by its writer id), or null. */
const pendingOf = (page: Page, id: string): Promise<string | null> =>
  page.evaluate((i) => {
    for (let n = 0; n < localStorage.length; n++) {
      const k = localStorage.key(n)!;
      if (
        k === `postapad:pending:${i}` ||
        (k.startsWith("postapad:pending:") && k.endsWith(`:${i}`))
      )
        return localStorage.getItem(k);
    }
    return null;
  }, id);

interface Store {
  ids(): string[];
  text(id: string): Promise<string>;
}
interface Ed {
  getValue(): string;
}
interface Revs {
  setIdleMs(ms: number): void;
  pending(): string[];
}
const stored = (page: Page, id: string) =>
  page.evaluate(
    (i) => (globalThis as unknown as { __postapadTest: Store }).__postapadTest.text(i),
    id,
  );
const ids = (page: Page) =>
  page.evaluate(() => (globalThis as unknown as { __postapadTest: Store }).__postapadTest.ids());
const editorValue = (page: Page) =>
  page.evaluate(() => (window as unknown as { __postapadEditor: Ed }).__postapadEditor.getValue());
const content = (page: Page) => page.locator(".editor-host .cm-content");
const type = (page: Page, text: string) => page.keyboard.type(text, { delay: 20 });
const body = (full: string) => full.replace(/^---\r?\n[\s\S]*?\r?\n---\r?\n/, "");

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
const waitSaved = (page: Page, id: string, text: string) =>
  expect.poll(async () => body(await stored(page, id))).toBe(text);
/**
 * Ends the edit session (blur), which may set the frontmatter `updated` value, and waits until that write is
 * stored, so the stored text read next is final.
 */
async function settle(page: Page, id: string): Promise<void> {
  // An explicit save ends the edit session. A scripted blur does not reliably do that in WebKit (the editor may
  // not see a focus change), which let the `updated` stamp land later, after the test had read the stored text.
  await page.keyboard.press("ControlOrMeta+s");
  await expect(page.getByText("Saved", { exact: true })).toBeVisible();
  await page.evaluate(() => (document.activeElement as HTMLElement | null)?.blur());
  await page.waitForTimeout(200);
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

test("a snapshot, its diff and a restore keep every version byte-exact", async ({ page }) => {
  await open(page);
  const id = await newNote(page);
  await content(page).click();
  await type(page, "첫 줄 first");
  await waitSaved(page, id, "첫 줄 first");
  await settle(page, id); // the dialog takes the focus: the edit session ends first
  const v1 = await stored(page, id);

  let dialog = await openHistory(page);
  await expect(dialog.getByTestId("history-empty")).toBeVisible();
  await dialog.getByTestId("history-snapshot").click();
  await expect(dialog.getByTestId("history-message")).toHaveText("Snapshot saved.");
  await expect(dialog.getByTestId("history-rev-0")).toHaveAttribute("data-reason", "manual");
  await expect(dialog.getByTestId("history-diff-empty")).toBeVisible(); // same as the current note
  // A second snapshot of the same text adds nothing.
  await dialog.getByTestId("history-snapshot").click();
  await expect(dialog.getByTestId("history-message")).toContainText("nothing new");
  await expect(dialog.locator("input[name=history-revision]")).toHaveCount(1);
  await dialog.getByTestId("history-close").click();
  await expect(dialog).toBeHidden();

  await content(page).click();
  await page.keyboard.press("End");
  await page.keyboard.press("Enter");
  await type(page, "둘째 second");
  await waitSaved(page, id, "첫 줄 first\n둘째 second");
  await settle(page, id);
  const v2 = await stored(page, id);

  // The edit session also set the frontmatter `updated` line, unless it ended within the same second.
  const updatedLine = (t: string) => /^updated: .*$/m.exec(t)?.[0];
  const stamped = updatedLine(v2) !== updatedLine(v1) ? 1 : 0;

  dialog = await openHistory(page);
  const diff = dialog.getByTestId("history-diff");
  await expect(diff.locator("ins")).toHaveCount(2 + stamped);
  await expect(diff.locator("del")).toHaveCount(1 + stamped);
  await expect(diff.locator("ins").last()).toContainText("둘째 second");
  await expect(diff.locator("del").last()).toContainText("no line break"); // the old last line had none
  await expect(dialog.getByTestId("history-diff-stats")).toHaveText(
    `${2 + stamped} lines added, ${1 + stamped} lines removed`,
  );

  await dialog.getByTestId("history-restore").click();
  await expect(dialog.getByTestId("history-message")).toContainText("Restored.");
  expect(await stored(page, id)).toBe(v1);
  await expect.poll(() => editorValue(page)).toBe("첫 줄 first");
  const reasons = dialog.locator("input[name=history-revision]");
  await expect(reasons).toHaveCount(3);
  expect(await reasons.evaluateAll((els) => els.map((e) => e.getAttribute("data-reason")))).toEqual(
    ["restore", "before-restore", "manual"],
  );
  // The replaced text is kept: compare it with the snapshot before it.
  await dialog.getByTestId("history-rev-1").check();
  await dialog.getByTestId("history-compare").selectOption("previous");
  await expect(diff.locator("ins").last()).toContainText("둘째 second");
  // ...and restoring it brings the second line back.
  await dialog.getByTestId("history-restore").click();
  await expect(dialog.getByTestId("history-message")).toContainText("Restored.");
  expect(await stored(page, id)).toBe(v2);
  await expect.poll(() => editorValue(page)).toBe("첫 줄 first\n둘째 second");
  await expect(reasons).toHaveCount(4);
  await dialog.getByTestId("history-close").click();
});

test("automatic snapshots follow the per-note switch and the settings switch", async ({ page }) => {
  await open(page);
  await page.evaluate(() =>
    (window as unknown as { __postapadRevisions: Revs }).__postapadRevisions.setIdleMs(400),
  );
  const id = await newNote(page);
  await content(page).click();
  await type(page, "not tracked");
  await waitSaved(page, id, "not tracked");
  const pending = () =>
    page.evaluate(() =>
      (window as unknown as { __postapadRevisions: Revs }).__postapadRevisions.pending(),
    );
  expect(await pending()).toEqual([]);

  let dialog = await openHistory(page);
  await expect(dialog.getByTestId("history-empty")).toBeVisible();
  await dialog.getByTestId("history-track").check();
  await dialog.getByTestId("history-close").click();

  await content(page).click();
  await page.keyboard.press("End");
  await type(page, " now tracked");
  await waitSaved(page, id, "not tracked now tracked");
  await settle(page, id); // the snapshot then holds the final text
  await expect.poll(pending).toEqual([]);
  dialog = await openHistory(page);
  await expect(dialog.getByTestId("history-rev-0")).toHaveAttribute("data-reason", "auto");
  await expect(dialog.getByTestId("history-diff-empty")).toBeVisible();
  await dialog.getByTestId("history-close").click();

  // The vault-wide switch in Settings, kept in the settings key.
  await page.getByTestId("menu-file").click();
  await page.getByRole("menuitem", { name: "Settings..." }).click();
  const settings = page.getByTestId("settings-dialog");
  await settings.getByTestId("settings-history").check();
  const raw = await page.evaluate(() => localStorage.getItem("postapad:settings"));
  expect(JSON.parse(raw!)).toMatchObject({ revisionHistory: true, revisionNotes: [id] });
});

test("a tab whose note is held elsewhere can look at the history", async ({ page }) => {
  await open(page);
  const id = await newNote(page);
  await content(page).click();
  await type(page, "shared");
  await waitSaved(page, id, "shared");
  const first = await openHistory(page);
  await first.getByTestId("history-snapshot").click();
  await expect(first.getByTestId("history-rev-0")).toBeVisible();
  await first.getByTestId("history-close").click();

  const other = await page.context().newPage();
  await open(other);
  await expect(other.getByTestId("banner-other-tab")).toHaveCount(0);
  const open2 = other.getByTestId("note-row").first().locator(".note-open");
  await open2.click();
  await expect(open2).toHaveAttribute("aria-current", "true");
  const dialog = await openHistory(other);
  await expect(other.getByTestId("banner-other-window")).toBeVisible();
  await expect(dialog.getByTestId("history-rev-0")).toBeVisible();
  await other.close();
});
