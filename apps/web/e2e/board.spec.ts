// Sticky board: pinned notes as cards, per-device places, keyboard and pointer moves, desktop only.
import type { Page } from "@playwright/test";
import { expect, test } from "./fixtures";

type Hook = {
  createInGroup(group: string, title: string): Promise<string>;
  pin(id: string, pinned: boolean): Promise<void>;
  setBody(id: string, body: string): Promise<void>;
  text(id: string): Promise<string>;
};

const seed = async (page: Page): Promise<string[]> => {
  await page.goto("/");
  await page.waitForFunction(() => "__postapadTest" in globalThis);
  return page.evaluate(async () => {
    const h = (window as unknown as { __postapadTest: Hook }).__postapadTest;
    const a = await h.createInGroup("", "Alpha");
    const b = await h.createInGroup("", "Beta");
    const c = await h.createInGroup("", "Gamma");
    await h.setBody(a, "# Alpha\nfirst line <b>x</b>\nsecond line\n");
    await h.pin(a, true);
    await h.pin(b, true);
    return [a, b, c];
  });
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

test("pinned notes show as cards with text, colour and shape, and no raw HTML", async ({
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
  const stored = await page.evaluate(() => localStorage.getItem("postapad:board:positions"));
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

test("dragging with the pointer moves a card and a click opens it", async ({ page }) => {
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
  await alpha.click();
  await expect(page.getByTestId("board")).toBeHidden();
});

test("the board is not offered in a narrow window", async ({ page }) => {
  await seed(page);
  await openBoard(page);
  await page.setViewportSize({ width: 600, height: 800 });
  await expect(page.getByTestId("board")).toBeHidden();
  await page.setViewportSize({ width: 1280, height: 800 });
  await expect(page.getByTestId("board")).toBeVisible();
});
