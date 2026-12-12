// A note open in its own window has exactly one writer: no sticker editor, no date picked in a sticker, and no stale
// main editor after the window closes.
import { expect, test } from "./fixtures";
import type { Page } from "@playwright/test";

type Hook = {
  createInGroup(group: string, title: string): Promise<string>;
  setBody(id: string, body: string): Promise<void>;
  text(id: string): Promise<string>;
};

const pad = (n: number) => String(n).padStart(2, "0");
const day = (offset: number): string => {
  const d = new Date();
  d.setDate(d.getDate() + offset);
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`;
};

async function seed(
  page: Page,
  bodies: Record<string, string>,
  onBoard: string[],
): Promise<Record<string, string>> {
  await page.goto("/");
  await page.waitForFunction(() => "__postapadTest" in globalThis);
  const ids = await page.evaluate(async (b) => {
    const h = (window as unknown as { __postapadTest: Hook }).__postapadTest;
    const out: Record<string, string> = {};
    for (const [title, body] of Object.entries(b)) {
      out[title] = await h.createInGroup("", title);
      await h.setBody(out[title]!, `# ${title}\n${body}`);
    }
    return out;
  }, bodies);
  for (const t of onBoard) {
    await page.getByTestId("note-row").filter({ hasText: t }).click({ button: "right" });
    await page.getByTestId("note-menu-board").click();
  }
  return ids;
}
const textOf = (page: Page, id: string) =>
  page.evaluate((i) => (window as unknown as { __postapadTest: Hook }).__postapadTest.text(i), id);
const card = (page: Page, title: string) =>
  page.getByTestId("board-card").filter({ hasText: title });

async function detach(page: Page, title: string): Promise<Page> {
  await page.getByTestId("note-row").filter({ hasText: title }).click({ button: "right" });
  const popup = page.waitForEvent("popup");
  await page.getByTestId("note-menu-window").click();
  const w = await popup;
  await expect(w.getByTestId("note-window")).toHaveAttribute("data-state", "ready");
  // The editor reads the note after the window is ready and ignores typing until it shows the text.
  await expect(w.locator(".cm-content")).toContainText(title);
  return w;
}

test("a sticker cannot edit a note that is open in its own window", async ({ page }) => {
  await seed(page, { Alpha: "first line\n" }, ["Alpha"]);
  await detach(page, "Alpha");
  await page.getByTestId("board-toggle").click();
  await expect(page.getByTestId("board")).toBeVisible();
  await card(page, "Alpha").focus();
  await page.keyboard.press("F2");
  await expect(page.getByTestId("toast")).toContainText("open in its own window");
  await expect(card(page, "Alpha").getByTestId("board-editor")).toHaveCount(0);
});

test("a date picked in a sticker lands in that sticker's note, not in the main editor's", async ({
  page,
}) => {
  const ids = await seed(page, { Alpha: "- [ ] task 📅 2099-01-01\n", Beta: "beta text\n" }, [
    "Alpha",
    "Beta",
  ]);
  // The main editor shows Beta; the sticker edits Alpha.
  await page
    .getByTestId("note-row")
    .filter({ hasText: "Beta" })
    .getByRole("button")
    .first()
    .click();
  // A row click opens the note after a moment and closes the board; wait for it before showing the board.
  await expect(page.locator(".editor-pane .cm-content")).toContainText("beta text");
  await page.getByTestId("board-toggle").click();
  await expect(page.getByTestId("board")).toBeVisible();
  const beta = await textOf(page, ids.Beta!);
  await card(page, "Alpha").focus();
  await page.keyboard.press("F2");
  const chip = card(page, "Alpha").locator(".cm-md-date");
  await expect(chip).toHaveCount(1);
  await chip.click();
  await expect(page.getByTestId("date-picker")).toBeVisible();
  await page.getByTestId("date-tomorrow").click();
  await expect(page.getByTestId("date-picker")).toBeHidden();
  await expect.poll(() => textOf(page, ids.Alpha!)).toContain(`📅 ${day(1)}`);
  expect(await textOf(page, ids.Beta!)).toBe(beta);
});

test("after its window closes the main editor shows what the window wrote before it accepts typing", async ({
  page,
}) => {
  const ids = await seed(page, { Alpha: "first line\n" }, []);
  await page
    .getByTestId("note-row")
    .filter({ hasText: "Alpha" })
    .getByRole("button")
    .first()
    .click();
  const main = page.locator(".editor-host .cm-content");
  await expect(main).toContainText("first line");
  const w = await detach(page, "Alpha");
  await expect(main).toHaveAttribute("contenteditable", "false");
  await w.locator(".cm-content").click();
  await w.keyboard.press("Control+End");
  await w.keyboard.type("typed in the window");
  await w.getByTestId("win-close").click();
  // The editor stays locked until it holds the window's text; typing then adds to it.
  await expect(main).toContainText("typed in the window");
  await expect(main).toHaveAttribute("contenteditable", "true");
  await main.click();
  await page.keyboard.press("Control+End");
  await page.keyboard.type(" and in the main window");
  await expect
    .poll(() => textOf(page, ids.Alpha!))
    .toContain("typed in the window and in the main window");
});
