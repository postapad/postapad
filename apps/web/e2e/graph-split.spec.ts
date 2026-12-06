import { expect, test } from "./fixtures";
import type { Page } from "@playwright/test";

type Hook = {
  setBody(id: string, body: string): Promise<void>;
  ids(): string[];
  indexed(): boolean;
  text(id: string): Promise<string>;
  createInGroup(group: string, title: string): Promise<string>;
};
const hook = <T>(page: Page, fn: (h: Hook, a: string[]) => Promise<T> | T, args: string[] = []) =>
  page.evaluate(
    ([src, a]) =>
      new Function("h", "a", `return (${src})(h, a)`)(
        (globalThis as unknown as { __postapadTest: Hook }).__postapadTest,
        a,
      ) as Promise<T>,
    [fn.toString(), args] as [string, string[]],
  );

async function newNote(page: Page, body: string): Promise<string> {
  const before = await page.locator("[data-testid=note-row]").count();
  await page.getByTestId("new-note").click();
  await expect(page.getByTestId("note-row")).toHaveCount(before + 1);
  const ids = await hook(page, (h) => h.ids());
  const id = ids[ids.length - 1]!;
  await hook(page, (h, a) => h.setBody(a[0]!, a[1]!), [id, body]);
  return id;
}

test.beforeEach(async ({ page }) => {
  await page.goto("/");
  await page.waitForFunction(() => "__postapadTest" in globalThis);
});

test("graph shows linked notes, filters by group and opens a note from the list", async ({
  page,
}) => {
  const a = await newNote(page, "# Alpha\n");
  await newNote(page, `# Beta\nsee [[${a}|alpha]]\n`);
  await newNote(page, "# Gamma\nalone\n");
  await hook(page, async (h) => {
    await h.createInGroup("work", "Delta");
  });
  await expect.poll(() => hook(page, (h) => h.ids().length)).toBe(4);
  await expect.poll(() => hook(page, (h) => h.indexed())).toBe(true);

  await page.getByTestId("open-graph").click();
  const view = page.getByTestId("graph-view");
  await expect(view).toBeVisible();
  await expect(page.getByTestId("graph-status")).toContainText("4 notes, 1 links");
  await expect(page.getByTestId("graph-item")).toHaveCount(4);
  // The linked notes come first in the list (most links).
  await expect(page.getByTestId("graph-item").first()).toContainText("1 links");

  await page.getByTestId("graph-filter-group").selectOption("work");
  await expect(page.getByTestId("graph-item")).toHaveCount(1);
  await expect(page.getByTestId("graph-status")).toContainText("1 notes, 0 links");
  await page.getByTestId("graph-filter-group").selectOption("");

  // Keyboard: arrow keys move through the list; Enter opens the note and closes the view.
  await page.getByTestId("graph-search").fill("beta");
  const item = page.getByTestId("graph-item");
  await expect(item).toHaveCount(1);
  await item.focus();
  await page.keyboard.press("Enter");
  await expect(page.getByTestId("views-pane")).toHaveCount(0);
  await expect(page.locator(".note-open[aria-current=true]")).toContainText("Beta");
});

test("split view shows a note by heading, merged equals the text, and the file is unchanged", async ({
  page,
}) => {
  const body = "intro\r\n# 하나\r\n본문\r\n## 하위\r\n```\r\n# 코드\r\n```\r\n# Two\r\nend";
  const id = await newNote(page, body);
  const before = await hook(page, (h, a) => h.text(a[0]!), [id]);
  await page.locator(".note-open").last().click();
  // Opening a note is asynchronous; the split view shows the open note, so wait until it is open.
  await expect(page.locator(".note-open[aria-current=true]")).toHaveCount(1);
  await page.getByTestId("open-split").click();
  const parts = page.getByTestId("split-part");
  await expect(parts).toHaveCount(3);
  await expect(parts.nth(1)).toContainText("본문");
  await expect(parts.nth(1)).toContainText("# 코드");
  await page.getByTestId("split-mode-merged").click();
  const merged = await page.getByTestId("split-merged").textContent();
  expect(merged).toBe(body);
  await page.getByTestId("split-mode-split").click();
  await page.getByTestId("split-level").selectOption("2");
  await expect(page.getByTestId("split-part")).toHaveCount(4);
  const after = await hook(page, (h, a) => h.text(a[0]!), [id]);
  expect(after).toBe(before);
});
