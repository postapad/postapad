// Board follow-ups: connect by keyboard, label changes in an open sticker editor, group shortcuts, wheel and
// pinch zoom, the open state across reloads, and the sticker menu keys.
import type { Page } from "@playwright/test";
import { expect, test } from "./fixtures";

type Hook = {
  createInGroup(group: string, title: string): Promise<string>;
  setBody(id: string, body: string): Promise<void>;
  text(id: string): Promise<string>;
};

const seed = async (page: Page, bodyA = "# Alpha\nfirst line\n"): Promise<string[]> => {
  await page.goto("/");
  await page.waitForFunction(() => "__postapadTest" in globalThis);
  const ids = await page.evaluate(async (body) => {
    const h = (window as unknown as { __postapadTest: Hook }).__postapadTest;
    const a = await h.createInGroup("", "Alpha");
    const b = await h.createInGroup("", "Beta");
    const c = await h.createInGroup("", "Gamma");
    await h.setBody(a, body);
    return [a, b, c];
  }, bodyA);
  for (const t of ["Alpha", "Beta", "Gamma"]) {
    await page.getByTestId("note-row").filter({ hasText: t }).click({ button: "right" });
    await page.getByTestId("note-menu-board").click();
  }
  return ids;
};
const openBoard = async (page: Page) => {
  await page.getByTestId("menu-view").click();
  await page.getByRole("menuitemcheckbox", { name: "Show sticky board" }).click();
  await expect(page.getByTestId("board")).toBeVisible();
};
const card = (page: Page, title: string) =>
  page.getByTestId("board-card").filter({ hasText: title });
const textOf = (page: Page, id: string) =>
  page.evaluate((i) => (window as unknown as { __postapadTest: Hook }).__postapadTest.text(i), id);

test("the sticker menu is driven by arrow keys, Escape returns focus, and Connect links two stickers", async ({
  page,
}) => {
  const [a, b] = await seed(page);
  await openBoard(page);
  await card(page, "Alpha").focus();
  await page.keyboard.press("ContextMenu");
  const menu = page.getByTestId("board-card-menu");
  await expect(menu).toBeVisible();
  await expect(page.getByTestId("board-menu-open")).toBeFocused();
  await page.keyboard.press("ArrowDown");
  await expect(page.getByTestId("board-menu-edit")).toBeFocused();
  await page.keyboard.press("ArrowUp");
  await expect(page.getByTestId("board-menu-open")).toBeFocused();
  await page.keyboard.press("End");
  await expect(page.getByTestId("board-menu-remove")).toBeFocused();
  await page.keyboard.press("Escape");
  await expect(menu).toBeHidden();
  await expect(card(page, "Alpha")).toBeFocused();

  await page.keyboard.press("ContextMenu");
  await page.getByTestId("board-menu-connect").click();
  const dlg = page.getByTestId("board-connect-dialog");
  await expect(dlg).toBeVisible();
  await dlg.getByTestId("board-connect-target").selectOption({ label: "Beta" });
  await dlg.getByRole("button", { name: "Connect" }).click();
  await expect(page.getByTestId("board-edge")).toHaveCount(1);
  await expect(page.getByTestId("board-edge")).toHaveAttribute("data-source", a!);
  await expect(page.getByTestId("board-edge")).toHaveAttribute("data-target", b!);
  expect((await textOf(page, a!)).trimEnd().endsWith(`[[${b}|Beta]]`)).toBe(true);
});

test("an open sticker editor follows a label colour change", async ({ page }) => {
  await seed(page, "# Alpha\n[중요] note\n");
  await openBoard(page);
  await card(page, "Alpha").focus();
  await page.keyboard.press("Enter");
  const chip = card(page, "Alpha").locator(".cm-md-label");
  await expect(chip).toHaveClass(/cm-md-label-red/);
  await page.keyboard.press("ControlOrMeta+Shift+P");
  await page.getByTestId("command-palette").locator("input").fill("label definitions");
  await page.keyboard.press("Enter");
  const dialog = page.getByTestId("labels-dialog");
  await expect(dialog).toBeVisible();
  await dialog.getByTestId("label-color").first().selectOption("green");
  await expect(chip).toHaveClass(/cm-md-label-green/);
});

test("group and ungroup have shortcuts, show in the shortcut table and the sticker menu", async ({
  page,
}) => {
  await seed(page);
  await openBoard(page);
  await card(page, "Alpha").click();
  await card(page, "Beta").click({ modifiers: ["Shift"] });
  await page.keyboard.press("Control+Alt+g");
  await expect(page.getByTestId("board-group-frame")).toHaveCount(1);
  await page.keyboard.press("Control+Alt+Shift+g");
  await expect(page.getByTestId("board-group-frame")).toHaveCount(0);
  await card(page, "Alpha").click({ button: "right" });
  await expect(page.getByTestId("board-menu-group")).toBeEnabled();
  await page.getByTestId("board-menu-group").click();
  await expect(page.getByTestId("board-group-frame")).toHaveCount(1);
  await page.keyboard.press("?");
  const table = page.getByTestId("shortcuts-dialog");
  await expect(table).toContainText("Group selected stickers");
  await expect(table).toContainText("Ungroup selected stickers");
  await expect(table).toContainText("Reset board zoom");
});

test("Ctrl+wheel zooms the board around the pointer, Ctrl+0 resets, the level shows", async ({
  page,
}) => {
  await seed(page);
  await openBoard(page);
  const reset = page.getByTestId("board-zoom-reset");
  await expect(reset).toHaveText("100%");
  const alpha = card(page, "Alpha");
  const box = (await alpha.boundingBox())!;
  const cx = box.x + box.width / 2;
  const cy = box.y + box.height / 2;
  await page.mouse.move(cx, cy);
  await page.keyboard.down("Control");
  await page.mouse.wheel(0, -200);
  await page.keyboard.up("Control");
  await expect(reset).not.toHaveText("100%");
  const z = parseInt((await reset.textContent())!, 10);
  expect(z).toBeGreaterThan(100);
  const after = (await alpha.boundingBox())!;
  expect(after.width).toBeGreaterThan(box.width);
  // The point under the pointer stayed near the pointer.
  expect(after.x).toBeLessThan(cx);
  expect(after.x + after.width).toBeGreaterThan(cx);
  await alpha.focus();
  await page.keyboard.press("ControlOrMeta+0");
  await expect(reset).toHaveText("100%");
});

test("the board stays open across a reload, and stays closed when it was closed", async ({
  page,
}) => {
  await seed(page);
  await openBoard(page);
  await page.reload();
  await expect(page.getByTestId("board")).toBeVisible();
  await page.getByTestId("menu-view").click();
  await page.getByRole("menuitemcheckbox", { name: "Show sticky board" }).click();
  await expect(page.getByTestId("board")).toBeHidden();
  await page.reload();
  await page.waitForFunction(() => "__postapadTest" in globalThis);
  await expect(page.getByTestId("board")).toBeHidden();
});
