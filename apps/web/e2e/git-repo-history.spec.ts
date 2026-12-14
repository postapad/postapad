// Repository history of a note against the fake GitHub: restore from a 10-commit history, a purged note coming back
// as a new note, and the "earlier history" line. Settings > Git backup is connected through the UI.
import type { Page } from "@playwright/test";
import { expect, test } from "./fixtures";
import { connectGit, makeFake, routeGithub } from "./support/route-github";
import { openSettingsCategory } from "./support/settings";

test.use({ serviceWorkers: "block" });

type Hook = {
  setBody(id: string, body: string): Promise<void>;
  setText(id: string, text: string): Promise<void>;
  text(id: string): Promise<string>;
  ids(): string[];
  rawPurge(id: string): Promise<void>;
};
const hook = <T>(page: Page, fn: (h: Hook) => Promise<T> | T): Promise<T> =>
  page.evaluate(`(${fn.toString()})(globalThis.__postapadTest)`) as Promise<T>;

test.beforeEach(async ({ page }) => {
  await page.goto("/");
  await page.waitForFunction(() => "__postapadTest" in globalThis);
});

async function newNote(page: Page, body: string): Promise<string> {
  const before = await page.getByTestId("note-row").count();
  await page.getByTestId("new-note").click();
  await expect(page.getByTestId("note-row")).toHaveCount(before + 1);
  const known = await hook(page, (h) => h.ids());
  const id = await page.evaluate(async (b) => {
    const h = (globalThis as unknown as { __postapadTest: Hook }).__postapadTest;
    const all = h.ids();
    const last = all[all.length - 1]!;
    await h.setBody(last, b);
    return last;
  }, body);
  void known;
  return id;
}

async function syncNow(page: Page, fake: ReturnType<typeof makeFake>) {
  const before = fake.head();
  const dialog = page.getByTestId("settings-dialog");
  await openSettingsCategory(page, "git");
  await dialog.getByTestId("git-sync").click();
  await expect.poll(() => fake.head()).not.toBe(before);
  await expect(dialog.getByTestId("git-report")).toContainText("Synced");
}

async function palette(page: Page, query: string) {
  await page.keyboard.press("Control+Shift+P");
  const dialog = page.getByRole("dialog");
  await dialog.getByRole("combobox").fill(query);
  // Enter runs the highlighted row of the list as rendered: wait until the list shows the filtered result.
  // The first word of the query is in the row's title; the unfiltered list starts with other commands.
  await expect(dialog.getByRole("option", { selected: true })).toContainText(
    new RegExp(query.split(" ")[0]!, "i"),
  );
  await page.keyboard.press("Enter");
}

test("restore a version from a 10-commit history", async ({ page }) => {
  const fake = makeFake();
  fake.seed({ "README.md": "backup" });
  await routeGithub(page, fake);
  const id = await newNote(page, "Plan\nversion 0\n");
  const dialog = await connectGit(page);
  await syncNow(page, fake);
  // Nine more commits of the same file arrive as pushes from elsewhere: the history list is read from the
  // repository, and nine UI syncs only add run time.
  const files = fake.files();
  const path = Object.keys(files).find((f) => f.endsWith(".md") && f !== "README.md")!;
  for (let i = 1; i <= 9; i++) {
    fake.seed({ ...files, [path]: files[path]!.replace("version 0", `version ${String(i)}`) });
  }
  await page.keyboard.press("Escape");
  await expect(dialog).toBeHidden();

  await page.getByTestId("note-row").first().click();
  await page.locator(".sidebar-toggle").focus(); // whatever has focus when the history opens gets it back
  await palette(page, "note history");
  await page.getByTestId("history-repo").click();
  await expect(page.getByTestId("repohistory-dialog")).toBeVisible();
  const items = page.getByTestId("repohistory-list").locator("input[type=radio]");
  await expect(items).toHaveCount(10);
  // Newest first: item 6 holds "version 3".
  await page.getByTestId("repohistory-item-6").check();
  await expect(page.getByTestId("history-diff")).toContainText("version 3");
  await page.getByTestId("repohistory-restore").click();
  await expect(page.getByTestId("repohistory-message")).toContainText("Restored");
  expect(
    await page.evaluate(
      (n) => (globalThis as unknown as { __postapadTest: Hook }).__postapadTest.text(n),
      id,
    ),
  ).toContain("version 3");
  // The replaced text is kept as a local snapshot.
  await page.getByTestId("repohistory-close").click();
  await expect(page.locator(".sidebar-toggle")).toBeFocused();
  await palette(page, "note history");
  await expect(page.getByTestId("history-rev-0")).toBeVisible();
});

test("a purged note comes back as a new note with a new id", async ({ page }) => {
  const fake = makeFake();
  fake.seed({ "README.md": "backup" });
  await routeGithub(page, fake);
  const id = await newNote(page, "Plan\nprecious text\n");
  await newNote(page, "Other\nstays\n");
  const dialog = await connectGit(page);
  await syncNow(page, fake);
  await page.evaluate(
    (n) => (globalThis as unknown as { __postapadTest: Hook }).__postapadTest.rawPurge(n),
    id,
  );
  await syncNow(page, fake);
  expect(Object.values(fake.files()).join()).not.toContain("precious");
  await page.keyboard.press("Escape");
  await expect(dialog).toBeHidden();

  await palette(page, "restore a note from the repository");
  await expect(page.getByTestId("repohistory-dialog")).toBeVisible();
  await expect(page.getByTestId("repohistory-item-0")).toBeVisible();
  await page.getByTestId("repohistory-item-0").check();
  await expect(page.getByTestId("repohistory-text")).toContainText("precious text");
  await page.getByTestId("repohistory-recover").click();
  await expect(page.getByTestId("repohistory-dialog")).toBeHidden();
  const ids = await hook(page, (h) => h.ids());
  expect(ids).not.toContain(id);
  const recovered = await page.evaluate(async () => {
    const h = (globalThis as unknown as { __postapadTest: Hook }).__postapadTest;
    for (const i of h.ids())
      if ((await h.text(i)).includes("precious text")) return { i, t: await h.text(i) };
    return null;
  });
  expect(recovered).not.toBeNull();
  expect(recovered!.i).not.toBe(id);
  expect(recovered!.t).toContain("Recovered: Plan");
});

test("the earlier-history line shows for a note created before the connection, not after", async ({
  page,
}) => {
  const fake = makeFake();
  fake.seed({ "README.md": "backup" });
  await routeGithub(page, fake);
  const oldId = await newNote(page, "Old note\nbody\n");
  await newNote(page, "Fresh note\nbody\n");
  await page.evaluate(async (n) => {
    const h = (globalThis as unknown as { __postapadTest: Hook }).__postapadTest;
    const old = new Date(Date.now() - 3 * 86_400_000).toISOString().slice(0, 19) + "+00:00";
    await h.setText(n, (await h.text(n)).replace(/^created: .*$/m, `created: ${old}`));
  }, oldId);
  const dialog = await connectGit(page);
  await syncNow(page, fake);
  await page.keyboard.press("Escape");
  await expect(dialog).toBeHidden();

  const row = page.getByTestId("note-row").filter({ hasText: "Old note" });
  await row.click();
  await expect(row).toHaveAttribute("data-selected", "true"); // opening a note is asynchronous; the command acts on the selected one
  await palette(page, "repository history of note");
  await expect(page.getByTestId("repohistory-item-0")).toBeVisible();
  await expect(page.getByTestId("repohistory-earlier")).toContainText("not in the repository");
  await page.getByTestId("repohistory-close").click();

  const fresh = page.getByTestId("note-row").filter({ hasText: "Fresh note" });
  await fresh.click();
  await expect(fresh).toHaveAttribute("data-selected", "true");
  await palette(page, "repository history of note");
  await expect(page.getByTestId("repohistory-item-0")).toBeVisible();
  await expect(page.getByTestId("repohistory-earlier")).toHaveCount(0);
});
