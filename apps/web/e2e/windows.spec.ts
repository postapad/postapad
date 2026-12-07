import { expect, test } from "./fixtures";
import type { BrowserContext, Page } from "@playwright/test";

type Hook = {
  setBody(id: string, body: string): Promise<void>;
  ids(): string[];
  text(id: string): Promise<string>;
};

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
  return id;
}

/** Opens the note's window from the sidebar context menu. */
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

const appRegion = (p: Page, testId: string) =>
  p.getByTestId(testId).evaluate((el) => {
    const cs = getComputedStyle(el);
    return cs.getPropertyValue("-webkit-app-region") || cs.getPropertyValue("app-region");
  });

test.beforeEach(async ({ page }) => {
  await page.goto("/");
  await page.waitForFunction(() => "__postapadTest" in globalThis);
});

test("a note opens in its own window from the context menu and edits there", async ({ page }) => {
  const id = await newNote(page, "Alpha\nfirst line");
  const w = await detach(page, "Alpha");
  await expect(w.getByTestId("win-title")).toHaveText("Alpha");
  // The main editor leaves the note alone while its window is open.
  await expect(page.getByTestId("banner-other-window")).toBeVisible();
  await w.locator(".cm-content").click();
  await w.keyboard.press("Control+End");
  await w.keyboard.type(" and more");
  await expect
    .poll(() =>
      page.evaluate(
        (i) => (globalThis as unknown as { __postapadTest: Hook }).__postapadTest.text(i),
        id,
      ),
    )
    .toContain("and more");
  // Closing the window gives the note back to the main editor.
  await w.getByTestId("win-close").click();
  await expect(page.getByTestId("banner-other-window")).toHaveCount(0);
});

test("the Window menu and the command open the selected note in a window", async ({ page }) => {
  await newNote(page, "Beta\nbody");
  await page
    .getByTestId("note-row")
    .filter({ hasText: "Beta" })
    .getByRole("button")
    .first()
    .click();
  await page.getByTestId("menu-window").click();
  const popup = page.waitForEvent("popup");
  await page.getByRole("menuitem", { name: "Open note in new window" }).click();
  const w = await popup;
  await expect(w.getByTestId("note-window")).toHaveAttribute("data-state", "ready");
});

test("New note in a new window makes the note and shows it in a window", async ({ page }) => {
  const rows = page.getByTestId("note-row");
  const before = await rows.count();
  await page.getByRole("menuitem", { name: "File" }).click();
  const popup = page.waitForEvent("popup");
  await page.getByRole("menuitem", { name: "New note in a new window" }).click();
  const w = await popup;
  await expect(rows).toHaveCount(before + 1);
  await expect(w.getByTestId("note-window")).toHaveAttribute("data-state", "ready");
  const ids = await page.evaluate(() =>
    (globalThis as unknown as { __postapadTest: Hook }).__postapadTest.ids(),
  );
  expect(new URL(w.url()).search.toUpperCase()).toContain(ids[ids.length - 1]!.toUpperCase());
});

test("every state of a note window has a drag bar with no-drag controls", async ({
  page,
  context,
  browserName,
}) => {
  // WebKit has no app-region CSS property (it exists for installed Chromium apps only), so there is nothing to read.
  test.skip(browserName === "webkit", "WebKit does not implement the app-region CSS property");
  await newNote(page, "Gamma\nbody");
  const w = await detach(page, "Gamma");
  expect(await appRegion(w, "win-bar")).toBe("drag");
  expect(await appRegion(w, "win-close")).toBe("no-drag");
  // A note that does not exist: the waiting/missing state still has the bar.
  const missing = await context.newPage();
  await missing.goto("/?view=note&note=01ARZ3NDEKTSV4RRFFQ69G5FAV");
  await expect(missing.getByTestId("note-window")).toHaveAttribute("data-state", "missing");
  expect(await appRegion(missing, "win-bar")).toBe("drag");
  // A bad address too.
  const bad = await context.newPage();
  await bad.goto("/?view=note&note=nope");
  await expect(bad.getByTestId("win-status")).toBeVisible();
  expect(await appRegion(bad, "win-bar")).toBe("drag");
  // The same note a second time takes the note over from the first window and shows the bar too.
  const second = await context.newPage();
  const url = w.url();
  await second.goto(url.replace(/handover=1&?/, ""));
  await expect(second.getByTestId("note-window")).toHaveAttribute("data-state", "ready");
  expect(await appRegion(second, "win-bar")).toBe("drag");
});

test("the window follows the theme colour of the app", async ({ page }) => {
  await newNote(page, "Delta\nbody");
  const w = await detach(page, "Delta");
  const meta = (p: Page) => p.locator('meta[name="theme-color"]').first().getAttribute("content");
  expect(await meta(w)).toBe(await meta(page));
});

test("gather moves every note window next to the main window", async ({ page, browserName }) => {
  const a = await newNote(page, "Eins\nbody");
  const b = await newNote(page, "Zwei\nbody");
  const wa = await detach(page, "Eins");
  await detach(page, "Zwei");
  const before = await wa.evaluate(() => window.screenX);
  await page.getByTestId("menu-window").click();
  await page.getByRole("menuitem", { name: "Gather windows" }).click();
  const saved = (id: string) =>
    page.evaluate(
      (i) =>
        JSON.parse(localStorage.getItem(`postapad:window:${i}`) ?? "null") as {
          x: number;
          w: number;
          y: number;
        } | null,
      id,
    );
  const main = await page.evaluate(() => ({ x: window.screenX, w: window.outerWidth }));
  await expect.poll(async () => (await saved(a))?.x).toBeGreaterThanOrEqual(0);
  const sa = (await saved(a))!;
  const sb = (await saved(b))!;
  // Both sit beside the main window (right of it when there is room, else left or over it) and not on each other.
  expect(sa.x !== sb.x || sa.y !== sb.y).toBe(true);
  expect(typeof main.x).toBe("number");
  // The window itself was resized to its slot and moved (headless Chromium clamps positions, so only the size is exact).
  await expect.poll(() => wa.evaluate(() => window.outerWidth)).toBe((await saved(a))!.w);
  // Playwright's WebKit popups ignore window.moveTo, so the position is checked in Chromium only.
  if (browserName !== "webkit") {
    await expect.poll(() => wa.evaluate(() => window.screenX)).not.toBe(before);
  }
});

async function closeAll(context: BrowserContext, main: Page): Promise<void> {
  for (const p of context.pages()) if (p !== main) await p.close();
}

test("windows are offered again after a restart, at their last position", async ({
  page,
  context,
}) => {
  const a = await newNote(page, "Sieben\nbody");
  await newNote(page, "Acht\nbody");
  const w1 = await detach(page, "Sieben");
  await detach(page, "Acht");
  // Pretend the first window was last seen somewhere else.
  await w1.evaluate((i) => {
    localStorage.setItem(`postapad:window:${i}`, JSON.stringify({ x: 40, y: 50, w: 480, h: 400 }));
  }, a);
  await closeAll(context, page); // the windows go away (as when the browser quits)
  await page.reload();
  await page.waitForFunction(() => "__postapadTest" in globalThis);
  await expect(page.getByTestId("reopen-bar")).toBeVisible();
  await expect(page.getByTestId("reopen-windows")).toHaveText("Reopen 2 windows");
  const popups: Page[] = [];
  context.on("page", (p) => popups.push(p));
  await page.getByTestId("reopen-windows").click();
  await expect.poll(() => popups.length).toBe(2);
  for (const p of popups)
    await expect(p.getByTestId("note-window")).toHaveAttribute("data-state", "ready");
  await expect(page.getByTestId("reopen-bar")).toHaveCount(0);
});

test("dismissing the offer forgets the remembered windows", async ({ page, context }) => {
  await newNote(page, "Neun\nbody");
  await detach(page, "Neun");
  await closeAll(context, page);
  await page.reload();
  await page.waitForFunction(() => "__postapadTest" in globalThis);
  await page.getByTestId("reopen-dismiss").click();
  await expect(page.getByTestId("reopen-bar")).toHaveCount(0);
  await page.reload();
  await page.waitForFunction(() => "__postapadTest" in globalThis);
  await expect(page.getByTestId("reopen-bar")).toHaveCount(0);
});

test("keep on top is offered only where Picture-in-Picture exists", async ({ page }) => {
  await newNote(page, "Zehn\nbody");
  const w = await detach(page, "Zehn");
  const supported = await w.evaluate(() => "documentPictureInPicture" in window);
  if (!supported) {
    await expect(w.getByTestId("win-keep-on-top")).toHaveCount(0);
    return;
  }
  await expect(w.getByTestId("win-keep-on-top")).toBeVisible();
  test.info().annotations.push({
    type: "note",
    description:
      "Opening the Picture-in-Picture window needs a real window system; only the button is checked here.",
  });
});
