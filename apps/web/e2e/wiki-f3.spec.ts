import type { Page } from "@playwright/test";
import { expect, test } from "./fixtures";

// Wiki features: red links (create a note from a link that points nowhere), the outline panel, recent changes.

interface Editor {
  getValue(): string;
  setValue(text: string): void;
  getSelection(): { from: number; to: number };
  setSelection(from: number, to?: number): void;
}
interface Hook {
  setBody(id: string, body: string): Promise<void>;
  ids(): string[];
}
const value = (page: Page) =>
  page.evaluate(() =>
    (window as unknown as { __postapadEditor: Editor }).__postapadEditor.getValue(),
  );
const content = (page: Page) => page.locator(".editor-host .cm-content");
const current = (page: Page) =>
  page.locator("[data-testid=note-row] .note-open[aria-current=true]");

async function openModifier(page: Page): Promise<"Meta" | "Control"> {
  return (await page.evaluate(() => /Mac/i.test(navigator.platform))) ? "Meta" : "Control";
}

async function newNote(page: Page, body: string): Promise<string> {
  const before = await page.locator("[data-testid=note-row]").count();
  await page.getByTestId("new-note").click();
  await expect(page.getByTestId("note-row")).toHaveCount(before + 1);
  const ids = await page.evaluate(() =>
    (globalThis as unknown as { __postapadTest: Hook }).__postapadTest.ids(),
  );
  const id = ids[ids.length - 1]!;
  await page.evaluate(
    ([i, b]) => (globalThis as unknown as { __postapadTest: Hook }).__postapadTest.setBody(i!, b!),
    [id, body],
  );
  return id.toUpperCase();
}

test.beforeEach(async ({ page }) => {
  await page.addInitScript(() => {
    (window as unknown as { __postapadE2E: boolean }).__postapadE2E = true;
  });
  await page.goto("/");
  await page.waitForFunction(() => "__postapadTest" in globalThis && "__postapadEditor" in window);
});

test.describe("red links", () => {
  test("a missing title link is drawn as a red link; clicking it offers to create the note", async ({
    page,
  }) => {
    const mod = await openModifier(page);
    await newNote(page, "# Source\nsee [[회의록]] and [[Plan]]\n");
    await expect(current(page)).toContainText("Source");
    await page.getByTestId("mode-full").click();
    const missing = page.locator(".cm-md-notelink-missing");
    await expect(missing).toHaveCount(2);
    const before = await value(page);

    await missing.first().click({ modifiers: [mod] });
    await expect(page.getByTestId("toast")).toContainText("No note “회의록” yet.");
    await page.getByTestId("toast-action").click();
    // The new note is shown and has the title; the source note's text did not change.
    await expect(current(page)).toContainText("회의록");
    await expect(page.getByTestId("note-row").filter({ hasText: "회의록" })).toHaveCount(1);
    await page.getByTestId("note-row").filter({ hasText: "Source" }).click();
    await expect(current(page)).toContainText("Source");
    await expect.poll(() => value(page)).toBe(before);
    // The link resolves now, without a reload.
    await expect(page.locator(".cm-md-notelink-missing")).toHaveCount(1);
    await expect(page.locator(".cm-md-notelink-ok")).toHaveCount(1);
  });

  test("[[ autocomplete offers Create note and inserts an id link in one undo step", async ({
    page,
  }) => {
    await newNote(page, "# Source\n");
    await content(page).click();
    await page.keyboard.press("Control+End");
    await page.keyboard.type("go [[Brand new");
    const create = page.locator("[data-testid=link-complete-item][data-create=true]");
    await expect(create).toHaveCount(1);
    await expect(create).toContainText("Create note “Brand new”");
    await create.click();
    await expect(page.getByTestId("note-row").filter({ hasText: "Brand new" })).toHaveCount(1);
    await expect.poll(() => value(page)).toMatch(/^# Source\ngo \[\[[0-9A-Z]{26}\|Brand new\]\]$/);
    await expect(current(page)).toContainText("Source"); // the editor stays on this note
    await page.keyboard.press("Control+z");
    await expect.poll(() => value(page)).toBe("# Source\ngo [[Brand new");
  });

  test("the broken links list creates the note for a missing title link", async ({ page }) => {
    await newNote(page, "# Dee\nsee [[Nowhere]]\n");
    await page.getByRole("menuitem", { name: "View", exact: true }).click();
    await page.getByRole("menuitemcheckbox", { name: "Show backlinks" }).click();
    await expect(page.getByTestId("broken-link")).toHaveCount(1);
    const btn = page.getByTestId("broken-create");
    await btn.click();
    await expect(page.getByTestId("note-row").filter({ hasText: "Nowhere" })).toHaveCount(1);
    await expect(page.getByTestId("broken-link")).toHaveCount(0);
    await expect(current(page)).toContainText("Dee");
  });
});

const selection = (page: Page) =>
  page.evaluate(() =>
    (window as unknown as { __postapadEditor: Editor }).__postapadEditor.getSelection(),
  );

test.describe("outline panel", () => {
  const body = [
    "# 회의록",
    "",
    "intro",
    "",
    "## Agenda",
    "",
    "```",
    "# not a heading",
    "```",
    "",
    "Setext title",
    "------------",
    "",
    "### Deep *one*",
    "",
  ].join("\n");

  async function showOutline(page: Page) {
    await page.getByRole("menuitem", { name: "View", exact: true }).click();
    await page.getByRole("menuitemcheckbox", { name: "Show outline" }).click();
    await expect(page.getByTestId("outline-panel")).toBeVisible();
  }

  for (const mode of ["markdown", "formatted", "full"] as const) {
    test(`lists the headings and a click lands on the heading in ${mode} mode`, async ({
      page,
    }) => {
      await newNote(page, body);
      await page.getByTestId(`mode-${mode}`).click();
      await showOutline(page);
      const items = page.getByTestId("outline-item");
      await expect(items).toHaveText(["회의록", "Agenda", "Setext title", "Deep one"]);
      await expect(page.getByTestId("outline-count")).toHaveText("4");
      // The caret is above every heading but the first one it is on: the first heading is the current one.
      for (const [i, offset] of [
        [1, body.indexOf("## Agenda")],
        [2, body.indexOf("Setext title")],
        [3, body.indexOf("### Deep")],
        [0, 0],
      ] as const) {
        await items.nth(i).click();
        await expect.poll(async () => (await selection(page)).from).toBe(offset);
        await expect(items.nth(i)).toHaveAttribute("aria-current", "location");
      }
    });
  }

  test("follows the caret and the text, and hides for a note without headings", async ({
    page,
  }) => {
    await newNote(page, "# One\n\ntext\n\n## Two\n");
    await showOutline(page);
    const items = page.getByTestId("outline-item");
    await expect(items).toHaveCount(2);
    await content(page).click();
    await page.keyboard.press("Control+End");
    await expect(items.nth(1)).toHaveAttribute("aria-current", "location");
    await page.keyboard.press("Control+Home");
    await expect(items.nth(0)).toHaveAttribute("aria-current", "location");
    // Typing a new heading adds a row without the editor losing focus.
    await page.keyboard.press("Control+End");
    await page.keyboard.type("\n### Three");
    await expect(items).toHaveCount(3);
    await expect(items.nth(2)).toHaveText("Three");
    await expect(content(page)).toBeFocused();
    await newNote(page, "plain text only\n");
    await expect(page.getByTestId("outline-empty")).toBeVisible();
  });

  test("copies a link to the heading", async ({ page, context, browserName }) => {
    // Playwright WebKit has no clipboard permissions (grantPermissions rejects "clipboard-write"), so the copy cannot be read back.
    test.skip(browserName === "webkit", "Playwright WebKit cannot grant clipboard permissions");
    await context.grantPermissions(["clipboard-read", "clipboard-write"]);
    const id = await newNote(page, "# Alpha & Omega\n");
    await showOutline(page);
    await page.getByTestId("outline-copy").click();
    await expect(page.getByTestId("toast")).toContainText("Link to the heading copied.");
    const clip = await page.evaluate(() => navigator.clipboard.readText());
    expect(clip).toBe(`[[${id}#Alpha & Omega|Alpha & Omega]]`);
  });
});

test.describe("recent changes view", () => {
  async function openRecent(page: Page) {
    await page.getByRole("menuitem", { name: "View", exact: true }).click();
    await page.getByRole("menuitem", { name: "Show recent changes" }).click();
    await expect(page.getByTestId("recent-view")).toBeVisible();
  }

  test("lists notes by day, moves an edited note to the top, and opens a note", async ({
    page,
  }) => {
    await newNote(page, "# First note\n");
    const second = await newNote(page, "# Second note\n");
    await openRecent(page);
    await expect(page.getByTestId("recent-day")).toHaveCount(1);
    await expect(page.getByTestId("recent-day").first()).toContainText("Today");
    const titles = page.locator("[data-testid=recent-row] .recent-title");
    await expect(titles).toHaveText(["Second note", "First note"]);
    await expect(page.getByTestId("recent-new")).toHaveCount(2);

    // Editing the first note (from outside the view, as another writer would) moves it to the top live.
    const ids = await page.evaluate(() =>
      (globalThis as unknown as { __postapadTest: Hook }).__postapadTest.ids(),
    );
    const first = ids.find((i) => i.toUpperCase() !== second)!;
    await page.evaluate(
      ([i, b]) =>
        (globalThis as unknown as { __postapadTest: Hook }).__postapadTest.setBody(i!, b!),
      [first, "# First note\nedited\n"],
    );
    await expect(titles.first()).toHaveText("First note");

    // Keyboard: arrows move between rows and Enter opens the note, closing the view.
    await page.getByTestId("recent-open").first().focus();
    await page.keyboard.press("ArrowDown");
    await expect(page.getByTestId("recent-open").nth(1)).toBeFocused();
    await page.keyboard.press("Enter");
    await expect(page.getByTestId("views-pane")).toHaveCount(0);
    await expect(current(page)).toContainText("Second note");
  });

  test("shows trashed notes on request with Restore, and offers History for a note", async ({
    page,
  }) => {
    await newNote(page, "# Keep me\n");
    await newNote(page, "# Drop me\n");
    await page
      .getByTestId("note-row")
      .filter({ hasText: "Drop me" })
      .getByRole("button", { name: "Move note to trash" })
      .click();
    await openRecent(page);
    const titles = page.locator("[data-testid=recent-row] .recent-title");
    await expect(titles).toHaveText(["Keep me"]);
    await page.getByTestId("recent-trash").check();
    await expect(titles).toHaveCount(2);
    const trashedRow = page.getByTestId("recent-row").filter({ hasText: "Drop me" });
    await expect(trashedRow.getByTestId("recent-trashed")).toBeVisible();
    await trashedRow.getByTestId("recent-restore").click();
    await expect(trashedRow.getByTestId("recent-history")).toBeVisible();
    await expect(page.getByTestId("recent-trashed")).toHaveCount(0);
    await trashedRow.getByTestId("recent-history").click();
    await expect(page.getByTestId("history-dialog")).toBeVisible();
  });

  test("the sidebar entry opens the view too", async ({ page }) => {
    await newNote(page, "# Only note\n");
    await page.getByTestId("open-recent").click();
    await expect(page.getByTestId("recent-view")).toBeVisible();
    await expect(page.getByTestId("views-tab-recent")).toHaveAttribute("aria-pressed", "true");
  });
});
