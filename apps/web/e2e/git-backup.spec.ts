// Settings > Git backup against the fake GitHub (packages/git-sync/test/support/fake-github.ts), reached by routing
// https://api.github.com in the page. Chromium; the fake answers like the REST API and records every request.
import type { Locator, Page } from "@playwright/test";
import { expect, test } from "./fixtures";
import {
  E2E_TOKEN,
  headCommitMessage,
  makeFake,
  routeGithub,
  setVisibility,
  type Hold,
} from "./support/github-route";
import { openSettingsCategory } from "./support/settings";

test.use({ serviceWorkers: "block" });

type Hook = { setBody(id: string, body: string): Promise<void>; ids(): string[] };

/**
 * Presses Sync and waits until a newer report is published and the button is idle again. The previous report stays on
 * screen until the click is handled, so its visibility says nothing.
 */
async function pressSync(dialog: Locator): Promise<void> {
  const report = dialog.getByTestId("git-report");
  const before =
    (await report.count()) === 0 ? null : await report.getAttribute("data-finished-at");
  await dialog.getByTestId("git-sync").click();
  await expect(report).toHaveAttribute("data-finished-at", /^\d+$/);
  await expect
    .poll(
      async () =>
        (await report.count()) > 0 && (await report.getAttribute("data-finished-at")) !== before,
    )
    .toBe(true);
  await expect(dialog.getByTestId("git-sync")).toHaveText("Sync");
}

async function openSettings(page: Page) {
  await page.keyboard.press("Control+Shift+P");
  await page.getByRole("dialog").getByRole("combobox").fill("settings");
  await page.keyboard.press("Enter");
  const dialog = page.getByTestId("settings-dialog");
  await expect(dialog).toBeVisible();
  await openSettingsCategory(page, "git");
  return dialog;
}

async function connect(page: Page, remember = false) {
  const dialog = await openSettings(page);
  await dialog.getByTestId("git-repo-input").fill("octo/notes");
  await dialog.getByTestId("git-token-input").fill(E2E_TOKEN);
  if (!remember) await dialog.getByTestId("git-dont-remember").check();
  await dialog.getByTestId("git-connect").click();
  await expect(dialog.getByTestId("git-connected")).toBeVisible();
  return dialog;
}

async function newNote(page: Page, body: string): Promise<void> {
  const before = await page.locator("[data-testid=note-row]").count();
  await page.getByTestId("new-note").click();
  await expect(page.getByTestId("note-row")).toHaveCount(before + 1);
  await page.evaluate(async (b) => {
    const h = (globalThis as unknown as { __postapadTest: Hook }).__postapadTest;
    const ids = h.ids();
    await h.setBody(ids[ids.length - 1]!, b);
  }, body);
}

test.beforeEach(async ({ page }) => {
  await page.goto("/");
  await page.waitForFunction(() => "__postapadTest" in globalThis);
});

test("a fresh profile makes no request to GitHub, even with the section open", async ({ page }) => {
  const fake = makeFake();
  const seen = await routeGithub(page, fake);
  const dialog = await openSettings(page);
  await expect(dialog.getByRole("heading", { name: "Git backup" })).toBeVisible();
  await expect(dialog.getByTestId("git-token-input")).toHaveAttribute("autocomplete", "off");
  await expect(dialog.getByTestId("git-token-input")).not.toHaveAttribute("type", "password");
  await page.keyboard.press("Escape");
  await page.reload();
  await page.waitForTimeout(300);
  expect(seen).toEqual([]);
  expect(fake.requests).toHaveLength(0);
});

test("a private repository: connect, record the connection time, Sync pushes the notes", async ({
  page,
}) => {
  const fake = makeFake();
  fake.seed({ "README.md": "# backup\n" });
  await routeGithub(page, fake);
  await newNote(page, "Backup me\nsome text");
  const dialog = await connect(page);
  await expect(dialog.getByTestId("git-repo")).toContainText("octo/notes (main)");
  await expect(dialog.getByTestId("git-visibility")).toHaveText("private");
  const at = Number(await dialog.getByTestId("git-connected-at").getAttribute("data-ms"));
  expect(Math.abs(Date.now() - at)).toBeLessThan(60_000);
  await expect(page.getByTestId("public-repo-bar")).toHaveCount(0);
  await expect(dialog.getByTestId("git-pending")).toContainText("not pushed");
  await expect(dialog.getByTestId("git-last-sync")).toHaveText("Not synced yet.");

  await pressSync(dialog);
  await expect(dialog.getByTestId("git-report")).toContainText("Synced");
  await expect(dialog.getByTestId("git-pending")).toHaveText("No changes waiting to be pushed.");
  await expect(dialog.getByTestId("git-last-sync")).toContainText("Last sync");
  const files = fake.files();
  const notePath = Object.keys(files).find((p) => p.endsWith(".md") && p !== "README.md");
  expect(notePath).toBeTruthy();
  expect(files[notePath!]).toContain("Backup me");
  expect(files["README.md"]).toBe("# backup\n");
  // The token never reaches storage in the clear, and the connection time stays after a reload.
  await page.reload();
  const again = await openSettings(page);
  await expect(again.getByTestId("git-connected")).toHaveCount(0); // "don't remember": the token is gone
  const stored = await page.evaluate(() => JSON.stringify(Object.entries(localStorage)));
  expect(stored).not.toContain("github_pat_");
  expect(stored).not.toContain(E2E_TOKEN);
});

test("until a repository is connected the page may not reach GitHub; one reload allows it", async ({
  page,
  allowProblems,
}) => {
  allowProblems(); // the browser logs the refused request
  const fake = makeFake();
  const seen = await routeGithub(page, fake, { current: null }, false);
  const blocked = await page.evaluate(() =>
    fetch("https://api.github.com/rate_limit").then(
      () => "reached",
      () => "refused",
    ),
  );
  expect(blocked).toBe("refused");
  const dialog = await openSettings(page);
  await expect(dialog.getByTestId("git-reload")).toBeVisible();
  await expect(dialog.getByTestId("git-form")).toHaveCount(0);
  await dialog.getByTestId("git-reload-button").click();
  await page.waitForFunction(() => "__postapadTest" in globalThis);
  // Settings reopen by themselves after the reload.
  const again = page.getByTestId("settings-dialog");
  await expect(again.getByTestId("git-form")).toBeVisible();
  await page.keyboard.press("Escape");
  await connect(page);
  expect(seen.length).toBeGreaterThan(0);
});

test("a wrong token is refused with a readable message and nothing is stored", async ({
  page,
  allowProblems,
}) => {
  allowProblems(); // the browser logs the 401 answer
  const fake = makeFake();
  await routeGithub(page, fake);
  const dialog = await openSettings(page);
  await dialog.getByTestId("git-repo-input").fill("octo/notes");
  await dialog.getByTestId("git-token-input").fill(`github_pat_${"y".repeat(40)}`);
  await dialog.getByTestId("git-connect").click();
  await expect(dialog.getByTestId("git-error")).toContainText("did not accept the token");
  await expect(dialog.getByTestId("git-connected")).toHaveCount(0);
});

test("a public repository shows the warning bar; the x is remembered until the visibility changes", async ({
  page,
}) => {
  const fake = makeFake({ visibility: "public" });
  fake.seed({ "README.md": "x" });
  await routeGithub(page, fake);
  const dialog = await connect(page, true);
  await expect(dialog.getByTestId("git-visibility")).toHaveText("public");
  const bar = page.getByTestId("public-repo-bar");
  await expect(bar).toBeVisible();
  await expect(bar).toContainText("octo/notes is public");
  await expect(bar).toContainText("can be read by anyone");

  // The settings dialog is modal: close it to reach the bar.
  await page.keyboard.press("Escape");
  await expect(dialog).toBeHidden();
  await bar.getByTestId("public-repo-bar-dismiss").click();
  await expect(bar).toHaveCount(0);
  // Another sync of the same public repository keeps it dismissed.
  await openSettings(page);
  await pressSync(dialog);
  await expect(dialog.getByTestId("git-report")).toBeVisible();
  await expect(bar).toHaveCount(0);
  // The dismissal and the remembered token survive a reload.
  await page.keyboard.press("Escape");
  await page.reload();
  await expect(page.getByTestId("sidebar")).toBeVisible();
  await expect(bar).toHaveCount(0);
  await openSettings(page);
  await expect(dialog.getByTestId("git-visibility")).toHaveText("public");

  // The repository becomes private (no bar), then public again: the bar returns.
  setVisibility(fake, "private");
  await pressSync(dialog);
  await page.waitForTimeout(1500);
  await expect(dialog.getByTestId("git-visibility")).toHaveText("private");
  await expect(bar).toHaveCount(0);
  setVisibility(fake, "public");
  await pressSync(dialog);
  await expect(dialog.getByTestId("git-visibility")).toHaveText("public");
  await expect(bar).toBeVisible();
});

test("disconnect forgets the repository and the bar goes away", async ({ page }) => {
  const fake = makeFake({ visibility: "public" });
  await routeGithub(page, fake);
  const dialog = await connect(page);
  await expect(page.getByTestId("public-repo-bar")).toBeVisible();
  await dialog.getByTestId("git-disconnect").click();
  await expect(dialog.getByTestId("git-form")).toBeVisible();
  await expect(page.getByTestId("public-repo-bar")).toHaveCount(0);
});

test("the commit message is the save time with its offset and nothing else", async ({ page }) => {
  const fake = makeFake();
  fake.seed({ "README.md": "x" });
  await routeGithub(page, fake);
  await newNote(page, "Private title\nprivate body");
  const dialog = await connect(page);
  await pressSync(dialog);
  await expect(dialog.getByTestId("git-report")).toContainText("Synced");
  const message = headCommitMessage(fake);
  expect(message).toMatch(/^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d[+-]\d\d:\d\d$/);
  expect(Math.abs(Date.parse(message!) - Date.now())).toBeLessThan(120_000);
});

test("two tabs: only one runs the sync, the other says it is syncing in another window", async ({
  context,
  page,
}) => {
  const fake = makeFake();
  const hold: Hold = { current: null };
  fake.seed({ "README.md": "x" });
  await routeGithub(context, fake, hold);
  await newNote(page, "Two tabs\nbody");
  const first = await connect(page, true);
  await page.keyboard.press("Escape");

  const other = await context.newPage();
  await other.goto("/");
  await other.waitForFunction(() => "__postapadTest" in globalThis);
  const second = await openSettings(other);
  await expect(second.getByTestId("git-connected")).toBeVisible();

  let release!: () => void;
  hold.current = new Promise<void>((resolve) => (release = resolve));
  await openSettings(page);
  await first.getByTestId("git-sync").click();
  await expect(first.getByTestId("git-sync")).toHaveText("Syncing...");
  await second.getByTestId("git-sync").click();
  await expect(second.getByTestId("git-report")).toContainText("Syncing in another window");
  expect(fake.count("POST /git/commits")).toBe(0);

  hold.current = null;
  release();
  await expect(first.getByTestId("git-report")).toContainText("Synced");
  expect(fake.count("POST /git/commits")).toBe(1);
  expect(Object.values(fake.files()).join("\n")).toContain("Two tabs");
});
