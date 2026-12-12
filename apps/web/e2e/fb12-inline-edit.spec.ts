import type { BrowserContext, CDPSession, Page } from "@playwright/test";
import { expect, test } from "./fixtures";

// "Edit inline": with Inline notes on and Edit inline on, a linked note shown in a box is edited in place. What is
// typed is saved to that note (its own save, lock and undo), never into the note that shows it.

interface Hook {
  setBody(id: string, body: string): Promise<void>;
  text(id: string): Promise<string>;
  ids(): string[];
}
const testHook = (page: Page) =>
  page.evaluate(() => (globalThis as unknown as { __postapadTest: Hook }).__postapadTest.ids());
const textOf = (page: Page, id: string) =>
  page.evaluate(
    (i) => (globalThis as unknown as { __postapadTest: Hook }).__postapadTest.text(i),
    id,
  );
const value = (page: Page) =>
  page.evaluate(() =>
    (window as unknown as { __postapadEditor: { getValue(): string } }).__postapadEditor.getValue(),
  );
const body = (full: string) => full.replace(/^---\r?\n[\s\S]*?\r?\n---\r?\n/, "");

async function open(page: Page): Promise<void> {
  await page.addInitScript(() => {
    (window as unknown as { __postapadE2E: boolean }).__postapadE2E = true;
  });
  await page.goto("/");
  await page.waitForFunction(() => "__postapadTest" in globalThis && "__postapadEditor" in window);
}

async function newNote(page: Page, text: string): Promise<string> {
  const before = await page.getByTestId("note-row").count();
  await page.getByTestId("new-note").click();
  await expect(page.getByTestId("note-row")).toHaveCount(before + 1);
  const id = (await testHook(page)).at(-1)!;
  await page.evaluate(
    ([i, b]) => (globalThis as unknown as { __postapadTest: Hook }).__postapadTest.setBody(i!, b!),
    [id, text],
  );
  return id.toUpperCase();
}

/** A target note and a host note embedding it (`anchor` adds `#heading`); the host is open, Edit inline on. */
async function setup(page: Page, targetBody: string, anchor = "") {
  const target = await newNote(page, targetBody);
  const host = await newNote(page, `# Host\n\n![[${target}${anchor}|Target]]\n\nafter\n`);
  await expect.poll(() => value(page)).toContain("after");
  await page.getByTestId("mode-formatted").click();
  await expect(page.getByTestId("note-embed")).toHaveCount(1);
  await page.getByTestId("embed-edit-toggle").click();
  const box = page.getByTestId("note-embed-inline");
  await expect(box).toHaveAttribute("data-state", "ready");
  return { target, host, box, hostText: await textOf(page, host), outer: await value(page) };
}

const line = (box: ReturnType<Page["getByTestId"]>, text: string) =>
  box.locator(".cm-line", { hasText: text });

test("typing in the box saves the linked note; the host note stays byte-identical; Ctrl+Z undoes only the box", async ({
  page,
}) => {
  await open(page);
  const { target, host, box, hostText, outer } = await setup(page, "# Target\n\nbody text\n");
  await line(box, "body text").click();
  await page.keyboard.press("End");
  await page.keyboard.type(" more", { delay: 20 });
  await expect
    .poll(async () => body(await textOf(page, target)))
    .toBe("# Target\n\nbody text more\n");
  expect(await textOf(page, host)).toBe(hostText);
  expect(await value(page)).toBe(outer);

  await page.keyboard.press("Control+z");
  await expect.poll(async () => body(await textOf(page, target))).toBe("# Target\n\nbody text\n");
  expect(await textOf(page, host)).toBe(hostText);
  expect(await value(page)).toBe(outer);

  // Turning Edit inline off shows the read-only box again; nothing changes.
  await page.getByTestId("embed-edit-toggle").click();
  await expect(page.getByTestId("note-embed-inline")).toHaveCount(0);
  await expect(page.getByTestId("note-embed")).toHaveCount(1);
  expect(await textOf(page, host)).toBe(hostText);
});

test("a section embed shows and edits only its section", async ({ page }) => {
  await open(page);
  const original = "# T\n\n## One\nfirst\n\n## Two\nsecond\n";
  const { target, box, host, hostText } = await setup(page, original, "#One");
  const content = box.locator(".cm-content");
  await expect(content).toContainText("first");
  await expect(content).not.toContainText("second");
  await line(box, "first").click();
  await page.keyboard.press("End");
  await page.keyboard.type("!", { delay: 20 });
  await expect
    .poll(async () => body(await textOf(page, target)))
    .toBe("# T\n\n## One\nfirst!\n\n## Two\nsecond\n");
  // Select all + Delete, and a paste over everything, never reach outside the section (nor remove its heading).
  await page.keyboard.press("Control+a");
  await page.keyboard.press("Delete");
  await page.keyboard.press("Control+a");
  await page.keyboard.insertText("pasted");
  const after = body(await textOf(page, target));
  expect(after.startsWith("# T\n\n## One\n")).toBe(true);
  expect(after.endsWith("\n## Two\nsecond\n")).toBe(true);
  expect(await textOf(page, host)).toBe(hostText);
});

test("composing Korean in the box neither drops nor duplicates text", async ({
  page,
  browserName,
}) => {
  // The section lock and the box kept through a composition are unit-tested (note-embed-inline-edit.test.ts).
  test.skip(browserName !== "chromium", "IME events are driven through the Chromium protocol");
  await open(page);
  const { target, box, host, hostText, outer } = await setup(page, "# Target\n\nx\n");
  await line(box, "x").click();
  await page.keyboard.press("End");
  const cdp: CDPSession = await page.context().newCDPSession(page);
  for (const step of ["ㅎ", "하", "한", "한ㄱ", "한그", "한글"])
    await cdp.send("Input.imeSetComposition", {
      text: step,
      selectionStart: step.length,
      selectionEnd: step.length,
    });
  await cdp.send("Input.insertText", { text: "한글" });
  await page.keyboard.type(" ok", { delay: 20 });
  await expect.poll(async () => body(await textOf(page, target))).toBe("# Target\n\nx한글 ok\n");
  await expect(box).toHaveAttribute("data-state", "ready"); // the box (and its editor) survived
  expect(await textOf(page, host)).toBe(hostText);
  expect(await value(page)).toBe(outer);
});

test("a note being edited in another tab is read-only in the box until taken over; then saved once", async ({
  page,
  context,
}: {
  page: Page;
  context: BrowserContext;
}) => {
  await open(page);
  const target = await newNote(page, "# Target\n\nshared\n");
  await newNote(page, `# Host\n\n![[${target}|Target]]\n`);
  const second = await context.newPage();
  await open(second);
  await second.getByTestId("note-row").filter({ hasText: "Target" }).first().click();
  await expect.poll(() => value(second)).toContain("shared");
  await expect(second.locator(".editor-host .cm-content").first()).toHaveAttribute(
    "contenteditable",
    "true",
  );

  await page.getByTestId("mode-formatted").click();
  await page.getByTestId("embed-edit-toggle").click();
  const box = page.getByTestId("note-embed-inline");
  await expect(box).toHaveAttribute("data-readonly", "other-window");
  await expect(box.getByTestId("note-embed-take-over")).toBeVisible();
  await expect(box.locator(".cm-content")).toHaveAttribute("contenteditable", "false");

  await box.getByTestId("note-embed-take-over").click();
  await expect(box).toHaveAttribute("data-state", "ready");
  await expect(box.locator(".cm-content")).toHaveAttribute("contenteditable", "true");
  await expect(box.getByTestId("note-embed-edit-status")).toHaveText(""); // the header no longer moves
  await line(box, "shared").click();
  await page.keyboard.press("End");
  await page.keyboard.type(" here", { delay: 20 });
  await expect.poll(async () => body(await textOf(page, target))).toBe("# Target\n\nshared here\n");
  await expect(second.getByTestId("banner-other-window")).toBeVisible();
  expect(body(await textOf(page, target)).match(/here/g)).toHaveLength(1);
});
