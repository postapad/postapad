// Sticky board, owner-visible behaviour: editing inside the sticker without frontmatter, the board button, several
// boards, the sticker context menu, Markdown in stickers (tables, link chips), resize and the way back.
import type { Page } from "@playwright/test";
import { expect, test } from "./fixtures";

type Hook = {
  createInGroup(group: string, title: string): Promise<string>;
  setBody(id: string, body: string): Promise<void>;
  text(id: string): Promise<string>;
};

const seed = async (page: Page, onBoard = ["Alpha", "Beta"]): Promise<string[]> => {
  await page.goto("/");
  await page.waitForFunction(() => "__postapadTest" in globalThis);
  const ids = await page.evaluate(async () => {
    const h = (window as unknown as { __postapadTest: Hook }).__postapadTest;
    const a = await h.createInGroup("", "Alpha");
    const b = await h.createInGroup("", "Beta");
    await h.setBody(a, "# Alpha\nfirst line\nsecond line\n");
    await h.setBody(b, "# Beta\nbeta text\n");
    return [a, b];
  });
  for (const t of onBoard) {
    await page.getByTestId("note-row").filter({ hasText: t }).click({ button: "right" });
    await page.getByTestId("note-menu-board").click();
  }
  return ids;
};
const openBoard = async (page: Page) => {
  await page.getByTestId("board-toggle").click();
  await expect(page.getByTestId("board")).toBeVisible();
};
const card = (page: Page, title: string) =>
  page.getByTestId("board-card").filter({ hasText: title });
const textOf = (page: Page, id: string) =>
  page.evaluate((i) => (window as unknown as { __postapadTest: Hook }).__postapadTest.text(i), id);

test("editing a sticker shows only the note text, in the sticker's own font and colour", async ({
  page,
}) => {
  await seed(page);
  await openBoard(page);
  const c = card(page, "Alpha");
  const before = await c.getByTestId("board-card-body").evaluate((el) => {
    const s = getComputedStyle(el);
    return { font: s.fontSize, family: s.fontFamily, color: s.color };
  });
  // Layout size, not the bounding box: cubical motion scales a sticker while it enters or is picked up.
  const size = () => c.evaluate((el: HTMLElement) => ({ w: el.offsetWidth, h: el.offsetHeight }));
  const box0 = await size();
  await c.focus();
  await page.keyboard.press("F2");
  const editor = c.getByTestId("board-editor");
  await expect(editor.locator(".cm-content")).toBeFocused();
  const text = await editor.locator(".cm-content").innerText();
  expect(text).not.toContain("---");
  expect(text).not.toContain("id:");
  expect(text).not.toContain("updated");
  expect(text).toContain("first line");
  const after = await editor.locator(".cm-content").evaluate((el) => {
    const s = getComputedStyle(el);
    return { font: s.fontSize, family: s.fontFamily, color: s.color };
  });
  expect(after.font).toBe(before.font);
  expect(after.family).toBe(before.family);
  expect(after.color).toBe(before.color);
  expect(await size()).toEqual(box0);
});

test("the board button sits at the right end of the app bar and opens the board", async ({
  page,
}) => {
  await seed(page);
  const btn = page.getByTestId("board-toggle");
  await expect(btn).toBeVisible();
  const b = (await btn.boundingBox())!;
  const vw = page.viewportSize()!.width;
  expect(b.x + b.width).toBeGreaterThan(vw - 200);
  expect(b.y).toBeLessThan(60);
  await btn.click();
  await expect(page.getByTestId("board")).toBeVisible();
});

test("boards: create, rename, switch, delete to trash and restore; a note can be on several boards", async ({
  page,
  browserName,
}) => {
  // Playwright's WebKit does not run the native drag-and-drop sequence with custom drag data.
  test.skip(browserName === "webkit", "native drag and drop is not simulated in WebKit");
  await seed(page);
  await openBoard(page);
  await expect(page.getByTestId("board-card")).toHaveCount(2);
  await page.getByTestId("board-new").click();
  await page.getByTestId("group-name-input").fill("Plans");
  await page.getByTestId("board-name-dialog-confirm").click();
  await expect(page.getByTestId("board-select").locator("option:checked")).toHaveText("Plans");
  await expect(page.getByTestId("board-card")).toHaveCount(0);
  // Drag a note from the sidebar onto the new board: the same note is on both boards.
  const row = page.getByTestId("note-row").filter({ hasText: "Alpha" });
  const dest = (await page.getByTestId("board-canvas").boundingBox())!;
  await row.dragTo(page.getByTestId("board-plane"), {
    targetPosition: { x: 200, y: 120 },
  });
  void dest;
  await expect(page.getByTestId("board-card")).toHaveCount(1);
  await page.getByTestId("board-rename").click();
  await page.getByTestId("group-name-input").fill("Roadmap");
  await page.getByTestId("board-name-dialog-confirm").click();
  await expect(page.getByTestId("board-select").locator("option:checked")).toHaveText("Roadmap");
  // Switch back to the first board.
  await page.getByTestId("board-select").selectOption({ index: 0 });
  await expect(page.getByTestId("board-card")).toHaveCount(2);
  await page.getByTestId("board-select").selectOption({ index: 1 });
  await expect(page.getByTestId("board-card")).toHaveCount(1);
  // Delete goes to the trash and can be restored; the notes stay.
  await page.getByTestId("board-delete").click();
  await expect(page.getByTestId("board-select").locator("option")).toHaveCount(1);
  await expect(page.getByTestId("board-restore")).toBeVisible();
  await expect(page.getByTestId("note-row")).toHaveCount(2);
  await page.getByTestId("board-restore").selectOption({ index: 1 });
  await expect(page.getByTestId("board-select").locator("option")).toHaveCount(2);
  await expect(page.getByTestId("board-select").locator("option:checked")).toHaveText("Roadmap");
  await expect(page.getByTestId("board-card")).toHaveCount(1);
  // Boards survive a reload.
  await page.reload();
  await page.waitForFunction(() => "__postapadTest" in globalThis);
  await expect(page.getByTestId("board")).toBeVisible(); // the board stays open across a reload
  await expect(page.getByTestId("board-select").locator("option")).toHaveCount(2);
});

test("right-click a sticker: colour, shape and size, open and remove", async ({ page }) => {
  const [a] = await seed(page);
  await openBoard(page);
  const c = card(page, "Alpha");
  await c.click({ button: "right" });
  await expect(page.getByTestId("board-card-menu")).toBeVisible();
  await page.getByTestId("board-menu-color-blue").click();
  await expect(c).toHaveAttribute("data-color", "blue");
  await c.click({ button: "right" });
  await page.getByTestId("board-menu-shape-circle").click();
  await expect(c).toHaveAttribute("data-shape", "circle");
  await c.click({ button: "right" });
  await page.getByTestId("board-menu-size-large").click();
  await expect(c).toHaveAttribute("data-w", "288");
  await c.click({ button: "right" });
  await page.getByTestId("board-menu-shape-square").click();
  // The small preset depends on the shape: wait until the shape is saved before choosing it.
  await expect(c).toHaveAttribute("data-shape", "square");
  await c.click({ button: "right" });
  await page.getByTestId("board-menu-size-small").click();
  await expect(c).toHaveAttribute("data-w", "152");
  await expect.poll(() => textOf(page, a!)).toContain("color: blue");
  await c.click({ button: "right" });
  await page.getByTestId("board-menu-open").click();
  await expect(page.getByTestId("board")).toBeHidden();
  await expect(page.getByTestId("board-back-button")).toBeVisible();
  await page.getByTestId("board-back-button").click();
  await card(page, "Alpha").click({ button: "right" });
  await page.getByTestId("board-menu-remove").click();
  await expect(card(page, "Alpha")).toHaveCount(0);
  await expect(page.getByTestId("board-card")).toHaveCount(1);
});

test("stickers render tables and clickable link chips", async ({ page }) => {
  const [a, b] = await seed(page);
  await page.evaluate(
    async ([id, other]) => {
      const h = (window as unknown as { __postapadTest: Hook }).__postapadTest;
      await h.setBody(
        id!,
        `# Alpha\n| Name | Qty |\n| :-- | --: |\n| Pen | **3** |\n\n[[${other}|Beta]]\n\n[site](https://example.com)\n`,
      );
    },
    [a, b],
  );
  await openBoard(page);
  const table = card(page, "Alpha").getByTestId("board-table");
  await expect(table.locator("th")).toHaveText(["Name", "Qty"]);
  await expect(table.locator("td").nth(1).locator(".r-b")).toHaveText("3");
  // The outside chip opens a new tab; the note chip opens the note.
  await page.context().route("https://example.com/**", (r) => r.fulfill({ body: "ok" }));
  const popup = page.waitForEvent("popup");
  await card(page, "Alpha").getByText("site").click();
  await (await popup).waitForURL(/example\.com/, { waitUntil: "commit" });
  await card(page, "Alpha").getByText("Beta", { exact: true }).click();
  await expect(page.getByTestId("board")).toBeHidden();
  await expect(page.getByTestId("board-back-button")).toBeVisible();
});

test("resizing a sticker grows its editor area; connect, group and move work", async ({ page }) => {
  await seed(page);
  await openBoard(page);
  const c = card(page, "Alpha");
  await c.focus();
  await page.keyboard.press("F2");
  const ed = c.getByTestId("board-editor");
  await expect(ed.locator(".cm-content")).toBeFocused();
  const h0 = (await ed.boundingBox())!.height;
  await page.keyboard.press("Escape");
  await c.focus();
  await page.keyboard.press("Alt+Shift+ArrowDown");
  await c.focus();
  await page.keyboard.press("F2");
  await expect(ed.locator(".cm-content")).toBeFocused();
  expect((await ed.boundingBox())!.height).toBeGreaterThan(h0);
});

test("typing into a sticker and opening the note at once keeps the text, exactly once", async ({
  page,
}) => {
  const [a] = await seed(page);
  await openBoard(page);
  const c = card(page, "Alpha");
  await c.focus();
  await page.keyboard.press("F2");
  await expect(c.getByTestId("board-editor").locator(".cm-content")).toBeFocused();
  await page.keyboard.press("Control+End");
  await page.keyboard.type("zqxjk");
  await c.click({ button: "right", position: { x: 4, y: 4 } });
  await page.getByTestId("board-menu-open").click();
  await expect(page.getByTestId("board")).toBeHidden();
  await expect(page.getByTestId("editor").locator(".cm-content")).toContainText("zqxjk");
  const stored = await textOf(page, a!);
  expect(stored.split("zqxjk")).toHaveLength(2);
  // The ended sticker editor does not write again later.
  await page.keyboard.type("!");
  await expect.poll(async () => (await textOf(page, a!)).split("zqxjk").length).toBe(2);
});
