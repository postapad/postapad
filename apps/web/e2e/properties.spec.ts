// The frontmatter is hidden in the editor and edited in the properties panel.
import type { Page } from "@playwright/test";
import { expect, test } from "./fixtures";

interface Store {
  ids(): string[];
  text(id: string): Promise<string>;
  setText(id: string, text: string): Promise<void>;
}
const hook = <T>(page: Page, fn: (s: Store, ...a: string[]) => Promise<T> | T, ...args: string[]) =>
  page.evaluate(
    ([src, a]) =>
      new Function("s", "a", `return (${src})(s, ...a)`)(
        (globalThis as unknown as { __postapadTest: Store }).__postapadTest,
        a,
      ) as Promise<T>,
    [fn.toString(), args] as const,
  );
const stored = (page: Page, id: string) => hook(page, (s, i) => s.text(i!), id);
const content = (page: Page) => page.locator(".editor-host .cm-content");
const body = (full: string) => full.replace(/^---\r?\n[\s\S]*?\r?\n---\r?\n/, "");

async function open(page: Page): Promise<string> {
  await page.addInitScript(() => {
    (window as unknown as { __postapadE2E: boolean }).__postapadE2E = true;
  });
  await page.goto("/");
  await page.waitForFunction(() => "__postapadTest" in globalThis && "__postapadEditor" in window);
  await page.getByTestId("new-note").click();
  await expect(content(page)).toHaveAttribute("contenteditable", "true");
  await expect.poll(async () => (await hook(page, (s) => s.ids())).length).toBe(1);
  return (await hook(page, (s) => s.ids()))[0]!;
}

test("the YAML is hidden in the editor, the caret cannot enter it, and the stored text is unchanged", async ({
  page,
}) => {
  const id = await open(page);
  const before = await stored(page, id);
  expect(before.startsWith("---\n")).toBe(true);
  await content(page).click();
  await page.keyboard.type("abc");
  await expect.poll(async () => body(await stored(page, id))).toBe("abc");
  const full = await stored(page, id);
  await expect(content(page)).not.toContainText("postapad");
  await expect(content(page)).not.toContainText("---");
  await expect(content(page)).toContainText("abc");
  // Ctrl+Home lands in the body, so typing there edits the body and never the frontmatter.
  await page.keyboard.press("ControlOrMeta+Home");
  await page.keyboard.type("z");
  await expect.poll(async () => body(await stored(page, id))).toBe("zabc");
  const now = await stored(page, id);
  expect(now.slice(0, now.length - 4)).toBe(full.slice(0, full.length - 3));
});

test("the properties panel shows every field, edits a known one and keeps unknown keys", async ({
  page,
}) => {
  const id = await open(page);
  const text = await stored(page, id);
  const withExtra = text.replace(/\n---\n/, "\nowner: ada\nlist:\n  - one\n  - two\n---\n");
  await hook(page, (s, i, t) => s.setText(i!, t!), id, withExtra);
  await page.getByTestId("properties-toggle").click();
  const panel = page.getByTestId("properties-panel");
  await expect(panel).toBeVisible();
  await expect(panel.getByTestId("properties-raw").filter({ hasText: "owner" })).toContainText(
    "ada",
  );
  await expect(panel.getByTestId("properties-raw").filter({ hasText: "list" })).toContainText(
    "two",
  );
  await panel.getByTestId("prop-title").fill("A new title");
  await panel.getByTestId("prop-title").press("Enter");
  await expect.poll(async () => await stored(page, id)).toContain("title: A new title\n");
  const after = await stored(page, id);
  expect(after).toContain("owner: ada\nlist:\n  - one\n  - two\n---\n");
  await panel.getByTestId("prop-pinned").check();
  await expect.poll(async () => await stored(page, id)).toContain("pinned: true\n");
  await expect(content(page)).not.toContainText("title:");
  // The View option shows the raw YAML, the menu entry closes the panel again.
  await page.evaluate(() =>
    localStorage.setItem("postapad:settings", JSON.stringify({ showFrontmatter: true })),
  );
  await page.reload();
  await page.waitForFunction(() => "__postapadTest" in globalThis && "__postapadEditor" in window);
  await page.getByTestId("note-row").first().click();
  await expect(content(page)).toContainText("owner: ada");
});
