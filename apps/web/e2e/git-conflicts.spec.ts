// Conflict resolution and the sync report with two simulated devices (two browser contexts, each with its own
// storage) syncing through one fake GitHub. Each of the four actions is run from the `Conflict:` note and from the
// sync report's list of unresolved conflicts.
import type { Browser, Page } from "@playwright/test";
import type { FakeGitHub } from "../../../packages/git-sync/test/support/fake-github";
import { expect, test } from "./fixtures";
import { E2E_TOKEN, makeFake, routeGithub } from "./support/github-route";
import { openSettingsCategory } from "./support/settings";

test.use({ serviceWorkers: "block" });
// Every test here runs two or three browser contexts and several syncs: under a loaded run (WebKit, many workers) that
// legitimately takes longer than the default, and it is the whole test that times out, never one wait.
test.beforeEach(() => {
  test.slow();
});

type Hook = {
  setBody(id: string, body: string): Promise<void>;
  text(id: string): Promise<string>;
  ids(): string[];
};
type Report = { outcome: string; finishedAt: number; items: { kind: string }[] };
type Git = { lastReport(): Report | null };

const BASE = "Plan\nalpha\nbeta\ngamma\n";

async function device(browser: Browser, baseURL: string, fake: FakeGitHub): Promise<Page> {
  const ctx = await browser.newContext({ baseURL });
  await routeGithub(ctx, fake);
  const page = await ctx.newPage();
  await page.goto("/");
  await page.waitForFunction(() => "__postapadTest" in globalThis && "__postapadGit" in globalThis);
  return page;
}

/**
 * Opens the command palette (the one place that knows its key). The page is brought to the front first: after another
 * window of the same context closed, WebKit leaves the key events with no focused page. Opening is idempotent, so a
 * press that was swallowed is simply repeated until the palette is there.
 */
async function openPalette(page: Page): Promise<void> {
  await page.bringToFront();
  await expect(async () => {
    await page.keyboard.press("Control+Shift+P");
    await expect(page.getByRole("dialog").getByRole("combobox")).toBeVisible({ timeout: 2000 });
  }).toPass();
}

/** Presses the app's own Sync button (connecting first when the page is not connected yet). */
async function sync(page: Page): Promise<Report> {
  await openPalette(page);
  await page.getByRole("dialog").getByRole("combobox").fill("settings");
  await page.keyboard.press("Enter");
  const dialog = page.getByTestId("settings-dialog");
  await expect(dialog).toBeVisible();
  await openSettingsCategory(page, "git");
  if (await dialog.getByTestId("git-form").isVisible()) {
    await dialog.getByTestId("git-repo-input").fill("octo/notes");
    await dialog.getByTestId("git-token-input").fill(E2E_TOKEN);
    await dialog.getByTestId("git-dont-remember").check();
    await dialog.getByTestId("git-connect").click();
  }
  // Done means a report newer than the one before the click is published and the button is idle again. The old
  // report stays on screen until the click is handled, so its visibility says nothing.
  const report = dialog.getByTestId("git-report");
  const before =
    (await report.count()) === 0 ? null : await report.getAttribute("data-finished-at");
  await dialog.getByTestId("git-sync").click();
  await expect
    .poll(
      async () =>
        (await report.count()) > 0 && (await report.getAttribute("data-finished-at")) !== before,
    )
    .toBe(true);
  await expect(dialog.getByTestId("git-sync")).toHaveText("Sync");
  await expect(dialog.getByTestId("git-report")).toBeVisible();
  await page.keyboard.press("Escape");
  await expect(dialog).toBeHidden();
  return page.evaluate(() =>
    (globalThis as unknown as { __postapadGit: Git }).__postapadGit.lastReport()!,
  );
}
const ids = (page: Page) =>
  page.evaluate(() => (globalThis as unknown as { __postapadTest: Hook }).__postapadTest.ids());
const text = (page: Page, id: string) =>
  page.evaluate(
    (i) => (globalThis as unknown as { __postapadTest: Hook }).__postapadTest.text(i),
    id,
  );
const setBody = (page: Page, id: string, body: string) =>
  page.evaluate(
    ([i, b]) => (globalThis as unknown as { __postapadTest: Hook }).__postapadTest.setBody(i!, b!),
    [id, body],
  );

/** Device A and B share a note; both edit line 3; A syncs first. B's sync leaves a `Conflict:` note. */
async function conflict(browser: Browser, baseURL: string) {
  const fake = makeFake();
  const a = await device(browser, baseURL, fake);
  await a.getByTestId("new-note").click();
  await expect(a.getByTestId("note-row")).toHaveCount(1);
  const [id] = await ids(a);
  await setBody(a, id!, BASE);
  expect((await sync(a)).outcome).toBe("synced");

  const b = await device(browser, baseURL, fake);
  expect((await sync(b)).outcome).toBe("synced");
  await expect(b.getByTestId("note-row")).toHaveCount(1);

  await setBody(a, id!, "Plan\nalpha\nbeta-remote\ngamma\n");
  const second = await sync(a);
  expect(second.outcome, JSON.stringify(second) + JSON.stringify(fake.requests.slice(-4))).toBe(
    "synced",
  );
  expect(Object.values(fake.files()).join(), "remote has the edit").toContain("beta-remote");
  await setBody(b, id!, "Plan\nalpha\nbeta-local\ngamma\n");
  const report = await sync(b);
  expect(JSON.stringify(report)).toContain("conflict-copy");
  await expect(b.getByTestId("note-row")).toHaveCount(2);
  const copy = (await ids(b)).find((x) => x !== id)!;
  return { fake, a, b, id: id!, copy };
}

async function openFrom(b: Page, how: "note" | "status", copy: string) {
  if (how === "note") {
    await b.getByTestId("note-row").filter({ hasText: "Conflict: Plan" }).click();
    await b.getByTestId("conflict-bar-open").click();
  } else {
    await openPalette(b);
    await b.getByRole("dialog").getByRole("combobox").fill("sync report");
    await b.keyboard.press("Enter");
    await expect(b.getByTestId("report-dialog")).toBeVisible();
    await expect(b.getByTestId("report-group-conflict-copy")).toBeVisible();
    await b.getByTestId("conflicts-resolve").click();
  }
  await expect(b.getByTestId("conflict-dialog")).toBeVisible();
  await expect(b.getByTestId("conflict-diff")).toContainText("beta-remote");
  await expect(b.getByTestId("conflict-diff")).toContainText("beta-local");
  void copy;
}

const pushed = (fake: FakeGitHub) => Object.values(fake.files()).join("\n");

for (const how of ["note", "status"] as const) {
  test.describe(`from the ${how}`, () => {
    test("keep remote", async ({ browser, baseURL }) => {
      const { fake, b, id, copy } = await conflict(browser, baseURL!);
      await openFrom(b, how, copy);
      await b.getByTestId("conflict-keep-remote").click();
      await expect(b.getByTestId("conflict-dialog")).toBeHidden();
      await expect(b.getByTestId("note-row")).toHaveCount(1);
      expect(await text(b, id)).toContain("beta-remote");
      expect(await text(b, copy)).toContain("beta-local"); // trashed, never purged
      await sync(b);
      expect(pushed(fake)).toContain("beta-remote");
    });

    test("keep local", async ({ browser, baseURL }) => {
      const { fake, b, id, copy } = await conflict(browser, baseURL!);
      await openFrom(b, how, copy);
      await b.getByTestId("conflict-keep-local").click();
      await expect(b.getByTestId("conflict-dialog")).toBeHidden();
      await expect(b.getByTestId("note-row")).toHaveCount(1);
      const t = await text(b, id);
      expect(t).toContain("beta-local");
      expect(t).not.toContain("Conflict:");
      expect(t).toContain(`id: ${id}`);
      await sync(b);
      expect(pushed(fake)).toContain("beta-local");
      expect(pushed(fake)).not.toContain("beta-remote");
    });

    test("keep both", async ({ browser, baseURL }) => {
      const { fake, b, id, copy } = await conflict(browser, baseURL!);
      await openFrom(b, how, copy);
      await b.getByTestId("conflict-keep-both").click();
      await expect(b.getByTestId("conflict-dialog")).toBeHidden();
      await expect(b.getByTestId("note-row")).toHaveCount(2);
      await expect(b.getByTestId("note-row").filter({ hasText: "Conflict:" })).toHaveCount(0);
      expect(await text(b, id)).toContain("beta-remote");
      expect(await text(b, copy)).toContain("Plan (local copy)");
      await sync(b);
      expect(pushed(fake)).toContain("beta-remote");
      expect(pushed(fake)).toContain("beta-local");
    });

    test("merge by hand", async ({ browser, baseURL }) => {
      const { fake, b, id, copy } = await conflict(browser, baseURL!);
      await openFrom(b, how, copy);
      // Per hunk: take the local side, then edit the result.
      const hunk = b.locator("[data-testid^=conflict-hunk-][data-testid$=-local]").first();
      await hunk.check();
      const result = b.getByTestId("conflict-result");
      await expect(result).toHaveValue(/beta-local/);
      await result.fill((await result.inputValue()).replace("beta-local", "beta-merged"));
      await b.getByTestId("conflict-merge").click();
      await expect(b.getByTestId("conflict-dialog")).toBeHidden();
      await expect(b.getByTestId("note-row")).toHaveCount(1);
      expect(await text(b, id)).toContain("beta-merged");
      await sync(b);
      expect(pushed(fake)).toContain("beta-merged");
    });
  });
}

test("the report lists skipped large files with the relay message, and conflicts raise a toast", async ({
  browser,
  baseURL,
}) => {
  const { b } = await conflict(browser, baseURL!);
  await expect(b.getByTestId("toast")).toContainText("conflicts");
  await b.getByTestId("toast-action").click();
  await expect(b.getByTestId("report-dialog")).toBeVisible();
  await expect(b.getByTestId("report-group-conflict-copy")).toBeVisible();
  // A large-file item (as the engine reports it) shows name and size and the relay message.
  await b.evaluate(() => {
    const w = globalThis as unknown as { __postapadReport: (r: unknown) => void };
    w.__postapadReport({
      vaultId: "V",
      startedAt: 0,
      finishedAt: 0,
      outcome: "synced",
      rounds: 1,
      pushed: null,
      head: null,
      pulledCount: 0,
      pushedCount: 0,
      items: [
        { kind: "large-file-skipped", path: "attachments/X/video.mp4", size: 60 * 1024 * 1024 },
      ],
    });
  });
  await expect(b.getByTestId("report-group-large-file-skipped")).toContainText("video.mp4");
  await expect(b.getByTestId("report-size")).toContainText("60.0 MB");
  await expect(b.getByTestId("report-large-note")).toContainText("relay server");
});

test("a note another window edits is held back by the sync and applied once that window is closed", async ({
  browser,
  baseURL,
}) => {
  const fake = makeFake();
  const a = await device(browser, baseURL!, fake);
  await a.getByTestId("new-note").click();
  await expect(a.getByTestId("note-row")).toHaveCount(1);
  const [id] = await ids(a);
  await setBody(a, id!, BASE);
  expect((await sync(a)).outcome).toBe("synced");
  const b = await device(browser, baseURL!, fake);
  expect((await sync(b)).outcome).toBe("synced");
  await expect(b.getByTestId("note-row")).toHaveCount(1);

  // A second window of device B takes the note's edit lock.
  const other = await b.context().newPage();
  await other.goto(`/?view=note&note=${id}`);
  await expect(other.locator(".editor-host .cm-content")).toHaveAttribute(
    "contenteditable",
    "true",
  );

  await setBody(a, id!, "Plan\nalpha\nbeta-remote\ngamma\n");
  expect((await sync(a)).outcome).toBe("synced");
  const held = await sync(b);
  expect(held.items.map((i) => i.kind)).toContain("apply-held");
  expect(await text(b, id!)).not.toContain("beta-remote");
  await openPalette(b);
  await b.getByRole("dialog").getByRole("combobox").fill("sync report");
  await b.keyboard.press("Enter");
  await expect(b.getByTestId("report-group-apply-held")).toBeVisible();
  await b.keyboard.press("Escape");

  await other.close();
  // The closed window's lock is freed by the browser a moment later: wait for that, then sync.
  await b.waitForFunction(
    async (name) => !(await navigator.locks.query()).held?.some((l) => l.name === name),
    `postapad:note-${id}`,
  );
  // The browser frees a closed window's lock on its own schedule, so a sync can still find the note held a moment
  // after the lock list looked free: the held-back note is simply applied by the next sync that finds it free.
  await expect
    .poll(async () => (await sync(b)).items.some((i) => i.kind === "apply-held"), {
      timeout: 40_000,
    })
    .toBe(false);
  expect(await text(b, id!)).toContain("beta-remote");
});
