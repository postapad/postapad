// Sticky board: any note can be put on it (pinning is separate), per-device places and sizes, groups, keyboard and
// pointer moves, the way back from an opened note, desktop only.
import type { Page } from "@playwright/test";
import { expect, test } from "./fixtures";
import { dragTo } from "./drag";
import { openSettingsCategory } from "./support/settings";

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
  await expect(page.getByTestId("board")).toBeVisible(); // the board stays open across a reload
  expect(await pos(page, "Alpha")).toEqual(p1);
  const after = await page.evaluate(
    (id) => (window as unknown as { __postapadTest: Hook }).__postapadTest.text(id),
    a!,
  );
  expect(after).toBe(before);
});

test("Ctrl+Enter opens the note in the app", async ({ page }) => {
  await seed(page);
  await openBoard(page);
  await card(page, "Beta").focus();
  await page.keyboard.press("Control+Enter");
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

test("dragging with the pointer moves a card and a double-click edits it in place", async ({
  page,
}) => {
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
  await expect(alpha.getByTestId("board-editor")).toBeVisible();
  await expect(alpha.locator(".cm-content")).toBeFocused();
  await expect(page.getByTestId("board")).toBeVisible(); // the note did not open in the editor
  // Ctrl+Enter on a focused sticker still opens the note.
  await page.keyboard.press("Escape");
  await card(page, "Beta").focus();
  await page.keyboard.press("Control+Enter");
  await expect(page.getByTestId("board")).toBeHidden();
});

test("a pinned note can be on the board too; pinned notes lead the list and unpinning is separate", async ({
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
  await dragTo(
    page.getByTestId("note-row").filter({ hasText: "Gamma" }),
    page.getByTestId("board-plane"),
    { x: 300, y: 200 },
  );
  await expect(card(page, "Gamma")).toBeVisible();
});

/** Opens a sticker's note with its button: the buttons show on hover, so the click waits for them to settle. */
async function openFromCard(page: Page, title: string): Promise<void> {
  await card(page, title).hover();
  await card(page, title).getByTestId("board-open").click();
}

test("back to board returns with the scroll and zoom of the board", async ({ page }) => {
  await seed(page);
  await openBoard(page);
  await page.getByTestId("board-zoom-in").click();
  const zoom = await page.getByTestId("board-zoom-reset").textContent();
  expect(zoom).toBe("125%");
  await openFromCard(page, "Alpha");
  await expect(page.getByTestId("board")).toBeHidden();
  await page.getByTestId("board-back-button").click();
  await expect(page.getByTestId("board")).toBeVisible();
  await expect(page.getByTestId("board-zoom-reset")).toHaveText("125%");
  await expect(page.getByTestId("board-back")).toBeHidden();
  // The shortcut does the same from the editor.
  await openFromCard(page, "Beta");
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

const textOf = (page: Page, id: string) =>
  page.evaluate((i) => (window as unknown as { __postapadTest: Hook }).__postapadTest.text(i), id);

test("Enter edits a sticker in place, saves like the editor and Esc ends it", async ({ page }) => {
  const [a] = await seed(page);
  await openBoard(page);
  await card(page, "Alpha").focus();
  await page.keyboard.press("Enter");
  const editor = card(page, "Alpha").getByTestId("board-editor");
  await expect(editor.locator(".cm-content")).toBeFocused();
  await page.keyboard.press("Control+End");
  await page.keyboard.type("typed in the sticker");
  await page.keyboard.press("Escape");
  await expect(card(page, "Alpha").getByTestId("board-editor")).toHaveCount(0);
  await expect(page.getByTestId("board")).toBeVisible();
  await expect.poll(() => textOf(page, a!)).toContain("typed in the sticker");
  await expect(card(page, "Alpha")).toContainText("typed in the sticker");
  expect(await textOf(page, a!)).toMatch(/^---[\s\S]*updated:/);
});

test("the Edit button edits a sticker; a click outside ends the edit", async ({ page }) => {
  await seed(page);
  await openBoard(page);
  await card(page, "Beta").hover();
  await card(page, "Beta").getByTestId("board-edit").click();
  await expect(card(page, "Beta").getByTestId("board-editor")).toBeVisible();
  await page.getByTestId("board-canvas").click({ position: { x: 700, y: 400 } });
  await expect(card(page, "Beta").getByTestId("board-editor")).toHaveCount(0);
});

test("a note open in the main editor is released before its sticker is edited (one writer)", async ({
  page,
}) => {
  const [a] = await seed(page);
  await page.getByTestId("note-row").filter({ hasText: "Alpha" }).click();
  await openBoard(page);
  await card(page, "Alpha").focus();
  await page.keyboard.press("Enter");
  await expect(card(page, "Alpha").getByTestId("board-editor")).toBeVisible();
  await expect(page.getByTestId("note-row").filter({ hasText: "Alpha" })).not.toHaveAttribute(
    "data-selected",
    "true",
  );
  await expect(card(page, "Alpha").locator(".cm-content")).toBeFocused();
  await page.keyboard.press("Control+End");
  await page.keyboard.type("one writer");
  // Opening the note writes the sticker's text first and ends the sticker edit.
  await card(page, "Alpha").click({ button: "right", position: { x: 4, y: 4 } });
  await page.getByTestId("board-menu-open").click();
  await expect(page.getByTestId("board")).toBeHidden();
  await expect(page.getByTestId("editor").locator(".cm-content")).toContainText("one writer");
  expect(await textOf(page, a!)).toContain("one writer");
});

test("dragging from the connector handle links the notes, shows an edge and Undo removes the link", async ({
  page,
}) => {
  const [a, b] = await seed(page);
  await openBoard(page);
  await expect(page.getByTestId("board-edge")).toHaveCount(0);
  const from = card(page, "Alpha");
  await from.hover();
  const h = (await from.getByTestId("board-connect").boundingBox())!;
  const to = (await card(page, "Beta").boundingBox())!;
  await page.mouse.move(h.x + h.width / 2, h.y + h.height / 2);
  await page.mouse.down();
  await page.mouse.move(to.x + to.width / 2, to.y + to.height / 2, { steps: 8 });
  await page.mouse.up();
  await expect(page.getByTestId("board-edge")).toHaveCount(1);
  await expect(page.getByTestId("board-edge")).toHaveAttribute("data-source", a!);
  await expect(page.getByTestId("board-edge")).toHaveAttribute("data-target", b!);
  const link = `[[${b}|Beta]]`;
  const stored = await textOf(page, a!);
  expect(stored.trimEnd().endsWith(link)).toBe(true);
  expect(await textOf(page, b!)).not.toContain("[[");
  await page.getByTestId("toast-action").click();
  await expect.poll(() => textOf(page, a!)).not.toContain(link);
  await expect(page.getByTestId("board-edge")).toHaveCount(0);
});

test("an edge follows the links in the notes; removing it lists the link and asks first", async ({
  page,
  browserName,
}) => {
  const [a, b] = await seed(page);
  await page.evaluate(
    async ([id, other]) => {
      const h = (window as unknown as { __postapadTest: Hook }).__postapadTest;
      await h.setBody(id!, `# Alpha\nsee [[${other}|Beta]] here\n`);
    },
    [a, b],
  );
  await openBoard(page);
  const edge = page.getByTestId("board-edge");
  await expect(edge).toHaveCount(1);
  // WebKit does not focus an SVG element programmatically; a click selects the edge there.
  if (browserName === "webkit") await edge.locator(".board-edge-hit").click({ force: true });
  else await edge.focus();
  await page.keyboard.press("Delete");
  const dialog = page.getByTestId("board-unlink-dialog");
  await expect(dialog).toBeVisible();
  await expect(page.getByTestId("board-unlink-list")).toContainText(`[[${b}|Beta]]`);
  await dialog.getByRole("button", { name: "Cancel" }).click();
  expect(await textOf(page, a!)).toContain(`[[${b}|Beta]]`); // nothing was written
  await edge.click({ button: "right", force: true });
  await page.getByTestId("board-edge-remove").click();
  await dialog.getByRole("button", { name: "Remove link" }).click();
  await expect(edge).toHaveCount(0);
  expect(await textOf(page, a!)).not.toContain("[[");
  expect(await textOf(page, a!)).toContain("see here");
});

test("a double-click or a long press on an edge shows the remove button beside it", async ({
  page,
}) => {
  const [a, b] = await seed(page);
  await page.evaluate(
    async ([id, other]) => {
      const h = (window as unknown as { __postapadTest: Hook }).__postapadTest;
      await h.setBody(id!, `# Alpha\nsee [[${other}|Beta]] here\n`);
    },
    [a, b],
  );
  await openBoard(page);
  const edge = page.getByTestId("board-edge");
  await expect(edge).toHaveCount(1);
  const hit = (await edge.locator(".board-edge-hit").boundingBox())!;
  const x = hit.x + hit.width / 2;
  const y = hit.y + hit.height / 2;
  const remove = page.getByTestId("board-edge-remove");

  await page.mouse.dblclick(x, y);
  await expect(remove).toBeVisible();
  const box = (await remove.boundingBox())!;
  expect(Math.abs(box.x - x)).toBeLessThan(60);
  expect(Math.abs(box.y - y)).toBeLessThan(60);
  await page.keyboard.press("Escape");
  await expect(remove).toHaveCount(0);

  // A short click does not open it; a press held still does.
  await page.mouse.click(x, y);
  await expect(remove).toHaveCount(0);
  await page.mouse.move(x, y);
  await page.mouse.down();
  await expect(remove).toBeVisible();
  await page.mouse.up();
  await expect(remove).toBeVisible();
  await remove.click();
  const dialog = page.getByTestId("board-unlink-dialog");
  await expect(dialog).toBeVisible();
  await dialog.getByRole("button", { name: "Remove link" }).click();
  await expect(edge).toHaveCount(0);
  expect(await textOf(page, a!)).not.toContain("[[");
});

test("in cubical, the stickers and links of the board being left fade out as copies nobody can reach", async ({
  page,
}) => {
  await page.emulateMedia({ reducedMotion: "no-preference" });
  const [a, b] = await seed(page);
  await page.evaluate(
    async ([id, other]) => {
      const h = (window as unknown as { __postapadTest: Hook }).__postapadTest;
      await h.setBody(id!, `# Alpha\nsee [[${other}|Beta]] here\n`);
    },
    [a, b],
  );
  await page.keyboard.press("Control+Shift+P");
  await page.getByRole("dialog").getByRole("combobox").fill("settings");
  await page.keyboard.press("Enter");
  const settings = page.getByTestId("settings-dialog");
  await openSettingsCategory(page, "appearance");
  await settings.getByLabel("Style").selectOption("cubical");
  await page.keyboard.press("Escape");
  await expect(settings).toBeHidden();
  await openBoard(page);
  await expect(page.getByTestId("board-card")).toHaveCount(2);
  await expect(page.getByTestId("board-edge")).toHaveCount(1);
  // Record what the exit layer ever holds, so the check does not depend on how fast the motion runs.
  await page.evaluate(() => {
    const layer = document.querySelector(".board-exit")!;
    const w = window as unknown as {
      exitSeen: { cards: number; edges: number; reachable: number };
    };
    w.exitSeen = { cards: 0, edges: 0, reachable: 0 };
    new MutationObserver(() => {
      w.exitSeen.cards = Math.max(w.exitSeen.cards, layer.querySelectorAll(".board-card").length);
      w.exitSeen.edges = Math.max(w.exitSeen.edges, layer.querySelectorAll(".board-edge").length);
      w.exitSeen.reachable += layer.querySelectorAll("[data-testid], [tabindex], [id]").length;
    }).observe(layer, { childList: true });
  });
  await page.getByTestId("board-new").click();
  await page.getByTestId("group-name-input").fill("Plans");
  await page.getByTestId("board-name-dialog-confirm").click();
  await expect(page.getByTestId("board-select").locator("option:checked")).toHaveText("Plans");
  await expect(page.getByTestId("board-card")).toHaveCount(0);
  await expect(page.getByTestId("board-edge")).toHaveCount(0);
  const seen = await page.evaluate(
    () =>
      (window as unknown as { exitSeen: { cards: number; edges: number; reachable: number } })
        .exitSeen,
  );
  expect(seen).toEqual({ cards: 2, edges: 1, reachable: 0 });
  // The copies go away once their motion ends.
  await expect(page.locator(".board-exit > *")).toHaveCount(0);
  expect(await page.locator(".board-exit").getAttribute("aria-hidden")).toBe("true");
});

test("stickers draw quotes, emphasis, code, headings, lists and links as formatted text", async ({
  page,
}) => {
  const [a, b] = await seed(page);
  await page.evaluate(
    async ([id, other]) => {
      const h = (window as unknown as { __postapadTest: Hook }).__postapadTest;
      await h.setBody(
        id!,
        `# Alpha
> quoted *italic*\n**bold** ~~gone~~ \`code\` [site](https://example.com) [[${other}|Beta]]\n- [x] task\n`,
      );
    },
    [a, b],
  );
  await openBoard(page);
  const body = card(page, "Alpha").getByTestId("board-card-body");
  await expect(body.locator(".pv[data-quote='1'] .r-i")).toHaveText("italic");
  await expect(body.locator(".r-b")).toHaveText("bold");
  await expect(body.locator(".r-s")).toHaveText("gone");
  await expect(body.locator(".r-c")).toHaveText("code");
  await expect(body.locator(".r-l")).toHaveCount(2);
  await expect(body.locator("a")).toHaveCount(0);
});

test("the board button in the app bar toggles the board", async ({ page }) => {
  await seed(page);
  const btn = page.getByTestId("board-toggle");
  await expect(btn).toHaveAttribute("aria-pressed", "false");
  await btn.click();
  await expect(page.getByTestId("board")).toBeVisible();
  await expect(btn).toHaveAttribute("aria-pressed", "true");
  await btn.click();
  await expect(page.getByTestId("board")).toBeHidden();
});

for (const style of ["classic", "cubical"]) {
  test(`board header keeps its controls on screen and the hint on one line (${style})`, async ({
    page,
  }) => {
    await page.setViewportSize({ width: 900, height: 700 });
    await page.addInitScript((s) => {
      localStorage.setItem("postapad:settings", JSON.stringify({ uiStyle: s, sidebarWidth: 520 }));
    }, style);
    await seed(page);
    await openBoard(page);
    const pane = (await page.getByTestId("board").boundingBox())!;
    for (const id of [
      "board-select",
      "board-new",
      "board-delete",
      "board-group",
      "board-zoom-in",
    ]) {
      const box = (await page.getByTestId(id).boundingBox())!;
      expect(box.x, id).toBeGreaterThanOrEqual(pane.x - 1);
      expect(box.x + box.width, id).toBeLessThanOrEqual(pane.x + pane.width + 1);
    }
    const select = (await page.getByTestId("board-select").boundingBox())!;
    expect(select.width).toBeGreaterThanOrEqual(100);
    const hint = (await page.locator("#board-hint").boundingBox())!;
    expect(hint.height).toBeLessThan(30);
  });
}
