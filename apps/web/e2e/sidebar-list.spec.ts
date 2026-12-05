// The note list is virtualized: with many notes only the rows near the viewport are in the DOM, while list
// semantics, selection, keyboard focus and search still cover every note.
import { ulid } from "@postapad/core";
import { expect, test } from "./fixtures";
import { seedNotes } from "./support/seed";

const COUNT = 300;
const pad = (i: number) => String(i).padStart(3, "0");

test.beforeEach(async ({ page }) => {
  await page.goto("/");
  await page.waitForFunction(() => "__postapadTest" in globalThis);
  // Note i is modified after note i - 1, so the list (newest first) starts with Note 299.
  const texts = Array.from({ length: COUNT }, (_, i) => {
    const id = ulid();
    return `---\nid: ${id}\ncreated: 2026-01-01T00:00:00Z\npostapad: 1\n---\n# Note ${pad(i)}\n\nbody word${pad(i)}x\n`;
  });
  await seedNotes(page, texts);
  await page.reload();
  await page.getByTestId("note-row").first().waitFor();
});

test("only rows near the viewport are rendered; each knows its place in the list", async ({
  page,
}) => {
  const rows = page.getByTestId("note-row");
  const rendered = await rows.count();
  expect(rendered).toBeGreaterThan(5);
  expect(rendered).toBeLessThan(80);
  await expect(page.getByTestId("view-notes")).toContainText(String(COUNT));
  const first = page.getByTestId("note-list").getByRole("listitem").first();
  await expect(first).toHaveAttribute("aria-posinset", "1");
  await expect(first).toHaveAttribute("aria-setsize", String(COUNT));
  await expect(first.getByTestId("note-title")).toHaveText("Note 299");

  // Scrolling to the end renders the last rows instead of the first ones.
  await page.locator(".note-list").evaluate((el) => (el.scrollTop = el.scrollHeight));
  const last = page.getByTestId("note-list").getByRole("listitem").last();
  await expect(last).toHaveAttribute("aria-posinset", String(COUNT));
  await expect(last.getByTestId("note-title")).toHaveText("Note 000");
  await expect(last).toBeInViewport();
  expect(await rows.count()).toBeLessThan(80);
});

test("arrow keys, Home and End move the focus through every note; Enter opens it", async ({
  page,
}) => {
  const titleOfFocus = () =>
    page.evaluate(
      () =>
        document.activeElement
          ?.closest("[data-testid=note-row]")
          ?.querySelector("[data-testid=note-title]")?.textContent,
    );
  await page.locator(".note-open").first().focus();
  await page.keyboard.press("ArrowDown");
  await page.keyboard.press("ArrowDown");
  expect(await titleOfFocus()).toBe("Note 297");
  await page.keyboard.press("End");
  expect(await titleOfFocus()).toBe("Note 000");
  await expect(page.locator(":focus")).toBeInViewport();
  await page.keyboard.press("ArrowUp");
  expect(await titleOfFocus()).toBe("Note 001");
  await page.keyboard.press("Enter");
  await expect(page.locator("[data-testid=note-row][data-selected]")).toContainText("Note 001");
  await page.keyboard.press("Home");
  expect(await titleOfFocus()).toBe("Note 299");
  await expect(page.locator(":focus")).toBeInViewport();
  // The selected note stays marked when it scrolls back into view.
  await page.keyboard.press("End");
  await expect(page.locator("[data-testid=note-row][data-selected] .note-open")).toHaveAttribute(
    "aria-current",
    "true",
  );
});

test("search covers notes that are not rendered, by title and by body", async ({ page }) => {
  const search = page.getByTestId("note-search");
  await search.fill("note 007");
  await expect(page.getByTestId("note-title")).toHaveText(["Note 007"]);
  await page.waitForFunction(() =>
    (globalThis as unknown as { __postapadTest: { indexed(): boolean } }).__postapadTest.indexed(),
  );
  await search.fill("word005x");
  await expect(page.getByTestId("note-title")).toHaveText(["Note 005"]);
  await expect(page.getByTestId("search-indexing")).toHaveCount(0);
});
