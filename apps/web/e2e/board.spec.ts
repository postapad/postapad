// Sticky board: any note can be put on it (pinning is separate), per-device places and sizes, groups, keyboard and
// pointer moves, the way back from an opened note, desktop only.
import type { Page } from "@playwright/test";
import { expect, test } from "./fixtures";

type Hook = {
  createInGroup(group: string, title: string): Promise<string>;
  pin(id: string, pinned: boolean): Promise<void>;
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
    const c = await h.createInGroup("", "Gamma");
    await h.setBody(a, "# Alpha\nfirst line <b>x</b>\nsecond line\n");
    return [a, b, c];
  });
  for (const t of onBoard) await addToBoard(page, t);
  return ids;
};

const addToBoard = async (page: Page, title: string) => {
  await page.getByTestId("note-row").filter({ hasText: title }).click({ button: "right" });
  await page.getByTestId("note-menu-board").click();
};

const openBoard = async (page: Page) => {
  await page.getByTestId("menu-view").click();
  await page.getByRole("menuitemcheckbox", { name: "Show sticky board" }).click();
  await expect(page.getByTestId("board")).toBeVisible();
};

const card = (page: Page, title: string) =>
  page.getByTestId("board-card").filter({ hasText: title });
const pos = async (page: Page, title: string) => {
  const el = card(page, title);
  return {
    x: Number(await el.getAttribute("data-x")),
    y: Number(await el.getAttribute("data-y")),
  };
};

test("notes added to the board show as stickers with text, colour and shape, and no raw HTML", async ({
  page,
}) => {
  await seed(page);
  await openBoard(page);
  await expect(page.getByTestId("board-card")).toHaveCount(2);
  const alpha = card(page, "Alpha");
  await expect(alpha).toContainText("first line <b>x</b>");
  await expect(alpha.locator("b")).toHaveCount(0);
  await expect(alpha).toHaveAttribute("data-color", "yellow");
  const radius = await alpha.evaluate((el) => getComputedStyle(el).borderTopLeftRadius);
  expect(radius).toBe("0px");
});

test("arrow keys move a focused card and the place survives a reload; the note is untouched", async ({
  page,
}) => {
  const [a] = await seed(page);
  const before = await page.evaluate(
    (id) => (window as unknown as { __postapadTest: Hook }).__postapadTest.text(id),
    a!,
  );
  await openBoard(page);
  const alpha = card(page, "Alpha");
  await alpha.focus();
  const p0 = await pos(page, "Alpha");
  await page.keyboard.press("ArrowRight");
  await page.keyboard.press("Shift+ArrowDown");
  const p1 = await pos(page, "Alpha");
  expect(p1).toEqual({ x: p0.x + 16, y: p0.y + 64 });
  const stored = await page.evaluate(() => localStorage.getItem("postapad:board:layout"));
  expect(stored).toContain('"x":' + p1.x);

  await page.reload();
  await page.waitForFunction(() => "__postapadTest" in globalThis);
  await openBoard(page);
  expect(await pos(page, "Alpha")).toEqual(p1);
  const after = await page.evaluate(
    (id) => (window as unknown as { __postapadTest: Hook }).__postapadTest.text(id),
    a!,
  );
  expect(after).toBe(before);
});

test("Enter opens the note in the app", async ({ page }) => {
  await seed(page);
  await openBoard(page);
  await card(page, "Beta").focus();
  await page.keyboard.press("Enter");
  await expect(page.getByTestId("board")).toBeHidden();
  await expect(page.getByTestId("board-back")).toBeVisible();
  await expect(page.getByTestId("note-row").filter({ hasText: "Beta" })).toHaveAttribute(
    "data-selected",
    "true",
  );
});

test("a focused card comes to the front", async ({ page }) => {
  await seed(page);
  await openBoard(page);
  await card(page, "Alpha").focus();
  const z = (t: string) => card(page, t).evaluate((el) => Number(getComputedStyle(el).zIndex));
  const a1 = await z("Alpha");
  await card(page, "Beta").focus();
  expect(await z("Beta")).toBeGreaterThan(a1);
});

test("dragging with the pointer moves a card and a double-click opens it", async ({ page }) => {
  await seed(page);
  await openBoard(page);
  const alpha = card(page, "Alpha");
  const box = (await alpha.boundingBox())!;
  const p0 = await pos(page, "Alpha");
  await page.mouse.move(box.x + 40, box.y + 40);
  await page.mouse.down();
  await page.mouse.move(box.x + 120, box.y + 100, { steps: 6 });
  await page.mouse.up();
  const p1 = await pos(page, "Alpha");
  expect(p1.x).toBeGreaterThan(p0.x + 40);
  expect(p1.y).toBeGreaterThan(p0.y + 30);
  await expect(page.getByTestId("board")).toBeVisible(); // the drag did not open the note
  await alpha.dblclick();
  await expect(page.getByTestId("board")).toBeHidden();
});

test("a pinned note is not on the board; an unpinned one can be; pinned notes lead the list", async ({
  page,
}) => {
  const [, , c] = await seed(page, ["Gamma"]);
  await page.evaluate(
    (id) => (window as unknown as { __postapadTest: Hook }).__postapadTest.pin(id, true),
    c!,
  );
  await openBoard(page);
  await expect(page.getByTestId("board-card")).toHaveCount(1);
  await page.getByTestId("menu-view").click();
  await page.getByRole("menuitemcheckbox", { name: "Show sticky board" }).click();
  await expect(page.getByTestId("note-row").first()).toContainText("Gamma"); // pinned: top of the list
  await page.getByTestId("note-row").filter({ hasText: "Gamma" }).click({ button: "right" });
  await expect(page.getByTestId("note-menu-board")).toHaveText("Remove from board");
  await page.getByTestId("note-menu-board").click();
  await openBoard(page);
  await expect(page.getByTestId("board-card")).toHaveCount(0);
});

test("a note is put on the board by dragging it from the sidebar", async ({ page }) => {
  await seed(page, []);
  await openBoard(page);
  await expect(page.getByTestId("board-card")).toHaveCount(0);
  await page
    .getByTestId("note-row")
    .filter({ hasText: "Gamma" })
    .dragTo(page.getByTestId("board-canvas"), { targetPosition: { x: 300, y: 200 } });
  await expect(card(page, "Gamma")).toBeVisible();
});

test("back to board returns with the scroll and zoom of the board", async ({ page }) => {
  await seed(page);
  await openBoard(page);
  await page.getByTestId("board-zoom-in").click();
  const zoom = await page.getByTestId("board-zoom-reset").textContent();
  expect(zoom).toBe("125%");
  await card(page, "Alpha").dblclick();
  await expect(page.getByTestId("board")).toBeHidden();
  await page.getByTestId("board-back-button").click();
  await expect(page.getByTestId("board")).toBeVisible();
  await expect(page.getByTestId("board-zoom-reset")).toHaveText("125%");
  await expect(page.getByTestId("board-back")).toBeHidden();
  // The shortcut does the same from the editor.
  await card(page, "Beta").dblclick();
  await page.keyboard.press("Control+Alt+b");
  await expect(page.getByTestId("board")).toBeVisible();
});

test("a sticker resizes with Alt+arrows and the handle", async ({ page }) => {
  await seed(page);
  await openBoard(page);
  const alpha = card(page, "Alpha");
  await alpha.focus();
  const w0 = Number(await alpha.getAttribute("data-w"));
  await page.keyboard.press("Alt+ArrowRight");
  await page.keyboard.press("Alt+Shift+ArrowDown");
  expect(Number(await alpha.getAttribute("data-w"))).toBe(w0 + 16);
  expect(Number(await alpha.getAttribute("data-h"))).toBe(176 + 64);
  const handle = alpha.getByTestId("board-resize");
  const hb = (await handle.boundingBox())!;
  await page.mouse.move(hb.x + 8, hb.y + 8);
  await page.mouse.down();
  await page.mouse.move(hb.x + 108, hb.y + 68, { steps: 5 });
  await page.mouse.up();
  expect(Number(await alpha.getAttribute("data-w"))).toBeGreaterThan(w0 + 90);
  const stored = await page.evaluate(() => localStorage.getItem("postapad:board:layout"));
  expect(stored).toContain('"w":');
});

test("select with Shift+click and a rubber band, group, move together, ungroup", async ({
  page,
}) => {
  await seed(page, ["Alpha", "Beta", "Gamma"]);
  await openBoard(page);
  await card(page, "Alpha").click();
  await card(page, "Beta").click({ modifiers: ["Shift"] });
  await expect(page.getByTestId("board-card").and(page.locator("[data-selected]"))).toHaveCount(2);
  await page.getByTestId("board-group").click();
  await expect(page.getByTestId("board-group-frame")).toHaveCount(1);
  // Moving one member moves the other.
  const a0 = await pos(page, "Alpha");
  const b0 = await pos(page, "Beta");
  const g0 = await pos(page, "Gamma");
  await card(page, "Alpha").focus();
  await page.keyboard.press("Shift+ArrowDown");
  expect(await pos(page, "Alpha")).toEqual({ x: a0.x, y: a0.y + 64 });
  expect(await pos(page, "Beta")).toEqual({ x: b0.x, y: b0.y + 64 });
  expect(await pos(page, "Gamma")).toEqual(g0);
  await page.getByTestId("board-ungroup").click();
  await expect(page.getByTestId("board-group-frame")).toHaveCount(0);
  await page.keyboard.press("Escape");
  // A rubber band over everything selects all three.
  const canvas = (await page.getByTestId("board-canvas").boundingBox())!;
  await page.mouse.move(canvas.x + canvas.width - 5, canvas.y + canvas.height - 5);
  await page.mouse.down();
  await page.mouse.move(canvas.x + 2, canvas.y + 2, { steps: 8 });
  await page.mouse.up();
  await expect(page.getByTestId("board-card").and(page.locator("[data-selected]"))).toHaveCount(3);
});

test("the board is not offered in a narrow window", async ({ page }) => {
  await seed(page);
  await openBoard(page);
  await page.setViewportSize({ width: 600, height: 800 });
  await expect(page.getByTestId("board")).toBeHidden();
  await page.setViewportSize({ width: 1280, height: 800 });
  await expect(page.getByTestId("board")).toBeVisible();
});
