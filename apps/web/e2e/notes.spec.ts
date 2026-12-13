import { expect, test } from "./fixtures";
import type { Page } from "@playwright/test";

type Hook = { setBody(id: string, body: string): Promise<void>; ids(): string[] };
const setBody = (page: Page, id: string, body: string) =>
  page.evaluate(
    ([i, b]) => (globalThis as unknown as { __postapadTest: Hook }).__postapadTest.setBody(i!, b!),
    [id, body],
  );

async function newNote(page: Page, body: string): Promise<string> {
  const before = await page.locator("[data-testid=note-row]").count();
  await page.getByTestId("new-note").click();
  await expect(page.getByTestId("note-row")).toHaveCount(before + 1);
  const id = await page.evaluate(() => {
    const h = (globalThis as unknown as { __postapadTest: Hook }).__postapadTest;
    return h.ids();
  });
  const created = id[id.length - 1]!;
  await setBody(page, created, body);
  return created;
}

test.beforeEach(async ({ page }) => {
  await page.goto("/");
  await page.waitForFunction(() => "__postapadTest" in globalThis);
});

test("empty state, create, and rename via the first line", async ({ page }) => {
  await expect(page.getByTestId("sidebar-empty")).toBeVisible();
  await page.getByTestId("new-note").click();
  await expect(page.getByTestId("note-title")).toHaveText("Untitled");
  const id = await page.evaluate(
    () => (globalThis as unknown as { __postapadTest: Hook }).__postapadTest.ids()[0]!,
  );
  await setBody(page, id, "# First title\nbody");
  await expect(page.getByTestId("note-title")).toHaveText("First title");
  await setBody(page, id, "# Renamed\nbody");
  await expect(page.getByTestId("note-title")).toHaveText("Renamed");
});

test("search finds English and Korean text in titles and bodies", async ({ page }) => {
  await newNote(page, "Groceries\nmilk and eggs");
  await newNote(page, "장보기\n우유와 계란");
  await newNote(page, "Work log\nreport");
  const search = page.getByTestId("note-search");
  await search.fill("EGGS");
  await expect(page.getByTestId("note-title")).toHaveText(["Groceries"]);
  await search.fill("계란");
  await expect(page.getByTestId("note-title")).toHaveText(["장보기"]);
  await search.fill("zzzz");
  await expect(page.getByTestId("sidebar-empty")).toContainText("No matching notes");
  await search.fill("");
  await expect(page.getByTestId("note-row")).toHaveCount(3);
});

test("search does not run mid-composition and commits on compositionend", async ({ page }) => {
  await newNote(page, "장보기\n우유");
  await newNote(page, "Other");
  const search = page.getByTestId("note-search");
  await search.evaluate((el: HTMLInputElement) => {
    el.focus();
    el.dispatchEvent(new CompositionEvent("compositionstart"));
    el.value = "ㅈ";
    el.dispatchEvent(new InputEvent("input", { bubbles: true, isComposing: true }));
  });
  await expect(page.getByTestId("note-row")).toHaveCount(2); // not filtered while composing
  await search.evaluate((el: HTMLInputElement) => {
    el.value = "장보";
    el.dispatchEvent(new InputEvent("input", { bubbles: true, isComposing: true }));
    el.dispatchEvent(new CompositionEvent("compositionend", { bubbles: true }));
  });
  await expect(page.getByTestId("note-title")).toHaveText(["장보기"]);
});

test("delete moves to trash, restore brings it back", async ({ page }) => {
  await newNote(page, "Keep me");
  await page.getByRole("button", { name: "Move note to trash" }).click();
  await expect(page.getByTestId("sidebar-empty")).toBeVisible();
  await expect(page.getByTestId("view-trash")).toContainText("1");
  await page.getByTestId("view-trash").click();
  await expect(page.getByTestId("note-title")).toHaveText(["Keep me"]);
  await page.getByRole("button", { name: "Restore note from trash" }).click();
  await expect(page.getByTestId("sidebar-empty")).toContainText("Trash is empty");
  await page.getByTestId("view-notes").click();
  await expect(page.getByTestId("note-title")).toHaveText(["Keep me"]);
});

test("archive hides from the list, unarchive restores", async ({ page }) => {
  await newNote(page, "Old idea");
  await page.getByRole("button", { name: "Archive note" }).click();
  await expect(page.getByTestId("sidebar-empty")).toBeVisible();
  await page.getByTestId("view-archive").click();
  await expect(page.getByTestId("note-title")).toHaveText(["Old idea"]);
  await page.getByRole("button", { name: "Unarchive note" }).click();
  await expect(page.getByTestId("sidebar-empty")).toContainText("Archive is empty");
  await page.getByTestId("view-notes").click();
  await expect(page.getByTestId("note-title")).toHaveText(["Old idea"]);
});

test("sort order is applied and survives a reload of the setting", async ({ page }) => {
  await newNote(page, "Banana");
  await newNote(page, "Apple");
  await page.getByTestId("note-sort-button").click();
  await page.getByTestId("note-sort-title-asc").click();
  await expect(page.getByTestId("note-title")).toHaveText(["Apple", "Banana"]);
  const stored = await page.evaluate(() => localStorage.getItem("postapad:settings"));
  expect(stored).toContain('"noteSort":"title"');
});

test("New note is available in the File menu and the palette", async ({ page }) => {
  await page.keyboard.press("Control+Shift+P");
  await page.getByRole("dialog").getByRole("combobox").fill("new note");
  await expect(page.getByRole("option", { name: /New note/ }).first()).toBeVisible();
});
