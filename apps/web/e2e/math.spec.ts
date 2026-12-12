import type { Page } from "@playwright/test";
import { expect, test } from "./fixtures";
import { openSettingsCategory } from "./support/settings";

// Math ($x$, $$x$$): drawn in Formatted and Rich text views and in print, never for prices, links or code; the saved
// text is untouched; KaTeX loads lazily from the app's own origin; links inside a formula are not followed; the
// setting turns it off.

interface Hook {
  setBody(id: string, body: string): Promise<void>;
  ids(): string[];
  text(id: string): Promise<string>;
}
const hook = (page: Page) =>
  page.evaluate(() => (globalThis as unknown as { __postapadTest: Hook }).__postapadTest.ids());
const setBody = (page: Page, id: string, body: string) =>
  page.evaluate(
    ([i, b]) => (globalThis as unknown as { __postapadTest: Hook }).__postapadTest.setBody(i!, b!),
    [id, body],
  );
const textOf = (page: Page, id: string) =>
  page.evaluate(
    (i) => (globalThis as unknown as { __postapadTest: Hook }).__postapadTest.text(i),
    id,
  );

const requests: string[] = [];

async function start(page: Page, body: string): Promise<string> {
  await page.goto("/");
  await page.waitForFunction(() => "__postapadTest" in globalThis && "__postapadEditor" in window);
  await page.getByTestId("new-note").click();
  await expect(page.getByTestId("note-row")).toHaveCount(1);
  const ids = await hook(page);
  const id = ids[ids.length - 1]!;
  await setBody(page, id, body);
  return id;
}

test.beforeEach(async ({ page }) => {
  requests.length = 0;
  page.on("request", (r) => {
    const u = new URL(r.url());
    if (u.protocol.startsWith("http") && u.hostname !== "localhost" && u.hostname !== "127.0.0.1")
      requests.push(r.url());
    if (/katex|KaTeX/.test(u.pathname)) requests.push(`local:${u.pathname}`);
  });
  await page.addInitScript(() => {
    (window as unknown as { __postapadE2E: boolean }).__postapadE2E = true;
    (window as unknown as { __printMath: number | null }).__printMath = null;
    window.print = () => {
      const root = document.getElementById("postapad-print-root");
      (window as unknown as { __printMath: number | null }).__printMath =
        root?.querySelectorAll(".katex").length ?? 0;
      (window as unknown as { __printFont: boolean }).__printFont =
        document.fonts.check("1em KaTeX_Main");
    };
  });
});

const BODY = "Energy $E=mc^2$ costs $5 and $6, also `$x$`.\n\n$$\n\\int_0^1 x\\,dx\n$$\n";

test("a note without math never loads KaTeX", async ({ page }) => {
  await start(page, "just text, $5 and $6 and `$x$`\n");
  await expect(page.locator(".editor-host .cm-content")).toContainText("just text");
  await page.waitForTimeout(300);
  expect(requests.filter((r) => r.startsWith("local:"))).toEqual([]);
  await expect(page.locator(".editor-host .katex")).toHaveCount(0);
});

test("Formatted view draws inline and block math, prices stay text, bytes unchanged", async ({
  page,
}) => {
  const id = await start(page, BODY);
  const host = page.locator(".editor-host");
  await expect(host.locator(".katex")).toHaveCount(2);
  await expect(host.locator(".cm-math-block .katex-display")).toHaveCount(1);
  await expect(host.locator(".cm-content")).toContainText("$5 and $6");
  await expect(host.locator(".cm-content")).toContainText("`$x$`".replace(/`/g, ""));
  expect(await textOf(page, id)).toContain(BODY);
  // Fonts come from the app's own origin, never from outside.
  await expect
    .poll(() => requests.some((r) => r.startsWith("local:") && r.endsWith(".woff2")))
    .toBe(true);
  expect(requests.filter((r) => !r.startsWith("local:"))).toEqual([]);
});

test("Rich text view draws math; a click shows the source, leaving draws it again", async ({
  page,
}) => {
  const id = await start(page, "Say $a+b$ now\n");
  await page.getByTestId("mode-full").click();
  const host = page.locator(".editor-host");
  await expect(host.locator(".katex")).toHaveCount(1);
  await host.locator(".cm-math").first().click();
  await expect(host.locator(".katex")).toHaveCount(0);
  await expect(host.locator(".cm-content")).toContainText("$a+b$");
  await page.keyboard.press("Home");
  await expect(host.locator(".katex")).toHaveCount(1);
  expect(await textOf(page, id)).toContain("Say $a+b$ now\n");
});

test("links and raw HTML inside a formula are not followed", async ({ page }) => {
  await start(
    page,
    "Links: $\\href{javascript:alert(1)}{x}$ and $\\url{http://evil.test/a}$ and $\\htmlClass{a}{b}$\n",
  );
  const host = page.locator(".editor-host");
  await expect(host.locator(".cm-math.math-done")).toHaveCount(3);
  await expect(host.locator(".katex a")).toHaveCount(0);
  expect(requests.filter((r) => !r.startsWith("local:"))).toEqual([]);
});

test("print draws the formulas with their fonts loaded", async ({ page }) => {
  await start(page, BODY);
  await expect(page.locator(".editor-host .katex")).toHaveCount(2);
  await page.getByRole("menuitem", { name: "File", exact: true }).click();
  await page.getByRole("menuitem", { name: "Print…" }).click();
  await page.getByTestId("print-run").click();
  await expect
    .poll(() =>
      page.evaluate(() => (window as unknown as { __printMath: number | null }).__printMath),
    )
    .toBe(2);
  expect(
    await page.evaluate(() => (window as unknown as { __printFont: boolean }).__printFont),
  ).toBe(true);
});

test("the setting turns math drawing off", async ({ page }) => {
  await start(page, "Say $a+b$ now\n");
  const host = page.locator(".editor-host");
  await expect(host.locator(".katex")).toHaveCount(1);
  await page.keyboard.press("Control+Shift+P");
  await page.getByRole("dialog").getByRole("combobox").fill("settings");
  await page.keyboard.press("Enter");
  await openSettingsCategory(page, "editor");
  const box = page.getByTestId("settings-math");
  await box.scrollIntoViewIfNeeded();
  await box.uncheck();
  await page.keyboard.press("Escape");
  await expect(host.locator(".katex")).toHaveCount(0);
  await expect(host.locator(".cm-content")).toContainText("$a+b$");
});

test("Rich text view: an arrow key beside a formula shows its source", async ({ page }) => {
  const id = await start(page, "Say $a+b$ now\n");
  await page.getByTestId("mode-full").click();
  const host = page.locator(".editor-host");
  await expect(host.locator(".katex")).toHaveCount(1);
  await host.locator(".cm-content").click();
  await page.keyboard.press("Control+Home");
  for (let i = 0; i < 4; i++) await page.keyboard.press("ArrowRight"); // "Say " -> in front of the formula
  await page.keyboard.press("ArrowRight");
  await expect(host.locator(".katex")).toHaveCount(0);
  await expect(host.locator(".cm-content")).toContainText("$a+b$");
  await page.keyboard.press("End");
  await expect(host.locator(".katex")).toHaveCount(1);
  await page.keyboard.press("ArrowLeft");
  expect(await textOf(page, id)).toContain("Say $a+b$ now\n");
});

test("with math off, $...$ is ordinary Markdown", async ({ page }) => {
  await page.addInitScript(() => {
    localStorage.setItem("postapad:settings", JSON.stringify({ mathRendering: false }));
  });
  await start(page, "Say $a *b* c$ now\n");
  const host = page.locator(".editor-host");
  await expect(host.locator(".cm-md-em")).toHaveCount(1);
  await expect(host.locator(".katex")).toHaveCount(0);
});
