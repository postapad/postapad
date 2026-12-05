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

/** Click the middle of `needle` inside the editor text. */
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
  await page.mouse.click(box!.x, box!.y);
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
  await expect(content(page)).toHaveAttribute("contenteditable", "true");
  await expect(page.getByTestId("note-title")).toHaveCount(2);
  // The new note loads its (empty) text asynchronously; set ours until it sticks.
  await expect(async () => {
    await setValue(page, "see [[Target B]] here");
    await page.waitForTimeout(200);
    expect(await value(page)).toBe("see [[Target B]] here");
  }).toPass();
  const before = page.url();
  await clickText(page, "Target B");
  await expect.poll(() => value(page)).toBe("# Target B\nbody of B");
  expect(page.url()).toBe(before);
  expect(
    await page.evaluate(() => (window as unknown as { __opened: unknown[] }).__opened.length),
  ).toBe(0);
});
