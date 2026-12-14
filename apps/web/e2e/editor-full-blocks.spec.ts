import type { Page } from "@playwright/test";
import { expect, test } from "./fixtures";

// Full mode block polish: quote bars per level, rule widget, collapsed fences, image placeholder without a
// request, and links: a note link opens that note in the app, an outside link opens a new tab, and neither ever
// navigates the app window.

interface Hook {
  getValue(): string;
  setValue(text: string): void;
}
const value = (page: Page) =>
  page.evaluate(() =>
    (window as unknown as { __postapadEditor: Hook }).__postapadEditor.getValue(),
  );
const setValue = (page: Page, text: string) =>
  page.evaluate(
    (t) => (window as unknown as { __postapadEditor: Hook }).__postapadEditor.setValue(t),
    text,
  );
const content = (page: Page) => page.locator(".editor-host .cm-content");

/** Ctrl/Cmd+click the middle of `needle` inside the editor text (a plain click only places the caret). */
async function clickText(page: Page, needle: string): Promise<void> {
  const box = await page.evaluate((n) => {
    const root = document.querySelector(".editor-host .cm-content")!;
    const walker = document.createTreeWalker(root, NodeFilter.SHOW_TEXT);
    for (let node = walker.nextNode(); node; node = walker.nextNode()) {
      const i = (node.textContent ?? "").indexOf(n);
      if (i < 0) continue;
      const r = document.createRange();
      r.setStart(node, i);
      r.setEnd(node, i + n.length);
      const b = r.getBoundingClientRect();
      return { x: b.x + b.width / 2, y: b.y + b.height / 2 };
    }
    return null;
  }, needle);
  expect(box, `text "${needle}" is drawn`).not.toBeNull();
  const mod = (await page.evaluate(() => /Mac/i.test(navigator.platform))) ? "Meta" : "Control";
  await page.keyboard.down(mod);
  await page.mouse.click(box!.x, box!.y);
  await page.keyboard.up(mod);
}

test.beforeEach(async ({ page }) => {
  await page.addInitScript(() => {
    (window as unknown as { __postapadE2E: boolean }).__postapadE2E = true;
    const w = window as unknown as { __opened: unknown[][] };
    w.__opened = [];
    window.open = (...args: unknown[]) => {
      w.__opened.push(args);
      return null;
    };
  });
  await page.goto("/");
  await expect(content(page)).toBeVisible();
  await page.waitForFunction(() => "__postapadEditor" in window);
  await page.getByTestId("new-note").click();
  await expect(content(page)).toHaveAttribute("contenteditable", "true");
  await page.getByTestId("mode-full").click();
  await expect(page.locator(".cm-full")).toHaveCount(1);
});

test("quote bars per level, rule widget, collapsed fences, image placeholder", async ({ page }) => {
  const requests: string[] = [];
  page.on("request", (r) => requests.push(r.url()));
  const text =
    "> one\n> > two\n> > > three\n\n---\n\n```\ncode\n```\n\n![a red cat](https://e.invalid/cat.png)\n";
  await setValue(page, text);
  await expect(page.locator(".cm-full-q1")).toHaveCount(1);
  await expect(page.locator(".cm-full-q2")).toHaveCount(1);
  await expect(page.locator(".cm-full-q3")).toHaveCount(1);
  await expect(page.locator(".cm-full-rule hr")).toHaveCount(1);
  await expect(page.locator(".cm-line", { hasText: "code" })).toHaveText("code");
  await expect(page.locator(".cm-md-codeblock")).toHaveCount(1);
  await expect(page.locator(".cm-full-image")).toHaveText("a red cat");
  await expect(page.locator(".cm-content img:not(.cm-widgetBuffer)")).toHaveCount(0);
  expect(requests.filter((u) => u.includes("e.invalid"))).toEqual([]);
  expect(await value(page)).toBe(text);
});

test("an outside link opens a new tab and leaves the app window alone", async ({ page }) => {
  const before = page.url();
  await setValue(page, "go [site](https://example.invalid/x) now");
  await clickText(page, "site");
  await expect
    .poll(() => page.evaluate(() => (window as unknown as { __opened: unknown[][] }).__opened))
    .toEqual([["https://example.invalid/x", "_blank", "noopener,noreferrer"]]);
  expect(page.url()).toBe(before);
  // A script link is never opened.
  await setValue(page, "[bad](javascript:alert(1)) and text");
  await clickText(page, "bad");
  expect(
    await page.evaluate(() => (window as unknown as { __opened: unknown[] }).__opened.length),
  ).toBe(1);
  expect(page.url()).toBe(before);
});

test("a note link opens that note in the app", async ({ page }) => {
  await content(page).click();
  await page.keyboard.type("# Target B", { delay: 20 });
  await page.keyboard.press("Enter");
  await page.keyboard.type("body of B", { delay: 20 });
  await expect(page.getByTestId("note-title").first()).toHaveText("Target B");
  await page.getByTestId("new-note").click();
  await expect(page.getByTestId("note-title")).toHaveCount(2);
  // The editor shows the new (empty) note once its text is loaded; until then it still holds note B's text.
  await expect.poll(() => value(page)).toBe("");
  await expect(content(page)).toHaveAttribute("contenteditable", "true");
  await setValue(page, "see [[Target B]] here");
  await expect.poll(() => value(page)).toBe("see [[Target B]] here");
  const before = page.url();
  await clickText(page, "Target B");
  await expect.poll(() => value(page)).toBe("# Target B\nbody of B");
  expect(page.url()).toBe(before);
  expect(
    await page.evaluate(() => (window as unknown as { __opened: unknown[] }).__opened.length),
  ).toBe(0);
});

test("a quote reads as one block: every line, the caret line included, keeps the bar and touches the next", async ({
  page,
}) => {
  const text = "intro\n\n> one\n> two\n> three\n\nafter\n";
  await setValue(page, text);
  await content(page).focus(); // focus first: in WebKit a native focus() after a programmatic selection moves the caret
  await page.evaluate(
    (n) =>
      (
        window as unknown as { __postapadEditor: { setSelection(a: number): void } }
      ).__postapadEditor.setSelection(n),
    text.indexOf("three") + 5,
  );
  const lines = page.locator(".cm-line.cm-full-q1");
  await expect(lines).toHaveCount(3);
  await expect(page.locator(".cm-activeLine.cm-full-q1")).toHaveCount(1);
  const rects = await lines.evaluateAll((els) =>
    els.map((el) => {
      const r = el.getBoundingClientRect();
      const cs = getComputedStyle(el);
      return {
        top: r.top,
        bottom: r.bottom,
        left: r.left,
        right: r.right,
        bar: cs.backgroundImage,
      };
    }),
  );
  for (const [i, r] of rects.entries()) {
    expect(r.bar, `line ${i} keeps its quote bar`).not.toBe("none");
    expect(r.left).toBe(rects[0]!.left);
    expect(r.right).toBe(rects[0]!.right);
    if (i > 0) expect(Math.abs(r.top - rects[i - 1]!.bottom)).toBeLessThan(0.5);
  }
  expect(await value(page)).toBe(text);
});

test("inline code and a fenced block inside a quote render as code; the toolbar wraps quoted text", async ({
  page,
}) => {
  const text = "> a `tick` b\n> ```js\n> let x = 1;\n>\n> y()\n> ```\n> plain words\n";
  await setValue(page, text);
  await expect(page.locator(".cm-md-code", { hasText: "tick" })).toHaveCount(1);
  await expect(page.locator(".cm-md-codeblock")).not.toHaveCount(0);
  const shown = await page.locator(".cm-content .cm-line").allInnerTexts();
  const body = shown.slice(shown.findIndex((l) => l.startsWith("a ")));
  expect(body.join("\n")).not.toMatch(/[>`]{1}(?!js)/);
  expect(body.join("\n")).toContain("let x = 1;");
  expect(await value(page)).toBe(text);
  // The code format on a selection inside the quote keeps the "> " markers and never touches the fenced lines.
  const from = text.indexOf("plain");
  await page.evaluate(
    ([a, b]) =>
      (
        window as unknown as { __postapadEditor: { setSelection(a: number, b: number): void } }
      ).__postapadEditor.setSelection(a!, b!),
    [from, from + 5],
  );
  await page.getByTestId("fmt-code").click();
  expect(await value(page)).toBe(text.replace("plain", "`plain`"));
  await page.evaluate(
    (a) =>
      (
        window as unknown as { __postapadEditor: { setSelection(a: number, b: number): void } }
      ).__postapadEditor.setSelection(a, a + 5),
    text.indexOf("let x") + 1,
  );
  await page.getByTestId("fmt-code").click();
  expect(await value(page)).toBe(text.replace("plain", "`plain`"));
});
