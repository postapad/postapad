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

const sel = (page: Page) =>
  page.evaluate(() =>
    (
      window as unknown as { __postapadEditor: { getSelection(): { from: number; to: number } } }
    ).__postapadEditor.getSelection(),
  );

test("a closing --- at the end of the file: typing starts a body line and never joins it", async ({
  page,
}) => {
  const id = await open(page);
  const bare = (await stored(page, id)).replace(/\n$/, "");
  expect(bare.endsWith("\n---")).toBe(true);
  await hook(page, (s, i, t) => s.setText(i!, t!), id, bare);
  await expect.poll(() => stored(page, id)).toBe(bare);
  await content(page).click();
  // Nothing typed: nothing written (byte-exact).
  await page.waitForTimeout(700);
  expect(await stored(page, id)).toBe(bare);
  await page.keyboard.type("ab");
  await expect(content(page)).toContainText("ab");
  await expect.poll(() => stored(page, id)).toBe(bare + "\nab");
  // Backspace at the body start cannot remove the line break and join the closing line.
  await page.keyboard.press("ControlOrMeta+Home");
  await page.keyboard.press("Backspace");
  await page.keyboard.press("End");
  await page.keyboard.type("c");
  await expect.poll(() => stored(page, id)).toBe(bare + "\nabc");
});

test("caret keys and select all stay in the body; text dropped at the top is moved, not lost", async ({
  page,
}) => {
  const id = await open(page);
  await content(page).click();
  await page.keyboard.type("first line");
  await page.keyboard.press("Enter");
  await page.keyboard.type("drag me");
  for (let i = 0; i < 3; i++) await page.keyboard.press("ArrowUp");
  expect(await sel(page)).toEqual({ from: 0, to: 0 });
  await page.keyboard.press("ControlOrMeta+a");
  expect(await sel(page)).toEqual({ from: 0, to: "first line\ndrag me".length });
  await page.keyboard.press("ControlOrMeta+End");
  await page.keyboard.press("Shift+Home");
  await expect.poll(async () => body(await stored(page, id))).toBe("first line\ndrag me");
  // Drag "drag me" and drop it on the top edge of the editor (where the hidden block is).
  await page.evaluate(() => {
    const el = document.querySelector(".editor-host .cm-content") as HTMLElement;
    const box = el.getBoundingClientRect();
    const line = [...el.querySelectorAll(".cm-line")].find((l) => l.textContent === "drag me")!;
    const out = new DataTransfer();
    line.dispatchEvent(new DragEvent("dragstart", { bubbles: true, dataTransfer: out }));
    const dt = new DataTransfer();
    dt.setData("Text", out.getData("Text"));
    el.dispatchEvent(
      new DragEvent("drop", {
        bubbles: true,
        cancelable: true,
        dataTransfer: dt,
        clientX: box.x + 5,
        clientY: box.y + 1,
      }),
    );
  });
  await expect.poll(async () => body(await stored(page, id))).toBe("drag mefirst line\n");
  await expect(content(page)).not.toContainText("postapad");
});

test("a frontmatter that is not valid YAML stays shown in the editor and read-only in the panel", async ({
  page,
}) => {
  const id = await open(page);
  const text = await stored(page, id);
  const bad = text.replace(/\n---\n/, "\ntitle: [oops\n---\n") + "body";
  await hook(page, (s, i, t) => s.setText(i!, t!), id, bad);
  await expect(content(page)).toContainText("title: [oops");
  await page.getByTestId("properties-toggle").click();
  await expect(page.getByTestId("properties-invalid")).toBeVisible();
  await expect(page.getByTestId("prop-title")).toHaveCount(0);
  // Fixed elsewhere: the block is hidden again, the body and caret stay.
  await hook(page, (s, i, t) => s.setText(i!, t!), id, text + "body");
  await expect(content(page)).not.toContainText("postapad");
  await expect(content(page)).toContainText("body");
  expect(await stored(page, id)).toBe(text + "body");
});

test("a title being typed is kept when an editor save lands meanwhile", async ({ page }) => {
  const id = await open(page);
  await page.getByTestId("properties-toggle").click();
  await content(page).click();
  await page.keyboard.type("body text");
  const title = page.getByTestId("prop-title");
  await title.click();
  // The body save (500 ms debounce) lands while the title is typed.
  await page.keyboard.type("Hello world", { delay: 120 });
  await expect(title).toBeFocused();
  await expect(title).toHaveValue("Hello world");
  await title.press("Enter");
  await expect.poll(() => stored(page, id)).toContain("title: Hello world\n");
  expect(body(await stored(page, id))).toBe("body text");
  // A change made elsewhere shows in the field once it is not being edited.
  await content(page).click();
  const now = await stored(page, id);
  await hook(
    page,
    (s, i, t) => s.setText(i!, t!),
    id,
    now.replace("title: Hello world", "title: Other"),
  );
  await expect(title).toHaveValue("Other");
});

test("Korean typed at the body start: no decoration change mid-composition, nothing lost or doubled", async ({
  page,
  browserName,
}) => {
  const id = await open(page);
  await content(page).click();
  const composing = (on: boolean) =>
    page.evaluate(
      (start) =>
        document.querySelector(".editor-host .cm-content")!.dispatchEvent(
          new CompositionEvent(start ? "compositionstart" : "compositionend", {
            bubbles: true,
            data: "",
          }),
        ),
      on,
    );
  const showYaml = (on: boolean) =>
    page.evaluate((show) => {
      localStorage.setItem("postapad:settings", JSON.stringify({ showFrontmatter: show }));
      window.dispatchEvent(new StorageEvent("storage", { key: "postapad:settings" }));
    }, on);
  // Simulated composition (both engines): the View option (changed in another tab) waits for its end.
  await composing(true);
  await showYaml(true);
  await page.waitForTimeout(200);
  await expect(content(page)).not.toContainText("postapad");
  await composing(false);
  await expect(content(page)).toContainText("postapad: 1");
  await composing(true);
  await showYaml(false);
  await page.waitForTimeout(200);
  await expect(content(page)).toContainText("postapad: 1");
  await composing(false);
  await expect(content(page)).not.toContainText("postapad");
  if (browserName !== "chromium") return; // a real IME is driven through the Chromium protocol only
  const cdp = await page.context().newCDPSession(page);
  for (const step of ["ㅎ", "하", "한", "한ㄱ", "한그", "한글"])
    await cdp.send("Input.imeSetComposition", {
      text: step,
      selectionStart: step.length,
      selectionEnd: step.length,
    });
  await cdp.send("Input.insertText", { text: "한글" });
  await expect.poll(async () => body(await stored(page, id))).toBe("한글");
  // A metadata change lands mid-composition at the very start of the body: adopted after the commit.
  await page.keyboard.press("ControlOrMeta+Home");
  for (const step of ["ㄱ", "가"])
    await cdp.send("Input.imeSetComposition", {
      text: step,
      selectionStart: step.length,
      selectionEnd: step.length,
    });
  const before = await stored(page, id);
  await hook(
    page,
    (s, i, t) => s.setText(i!, t!),
    id,
    before.replace("\n---\n", "\ntitle: Zed\n---\n"),
  );
  await page.waitForTimeout(300);
  await cdp.send("Input.imeSetComposition", { text: "강", selectionStart: 1, selectionEnd: 1 });
  await cdp.send("Input.insertText", { text: "강" });
  await expect.poll(async () => await stored(page, id)).toContain("title: Zed\n---\n강한글");
  await expect(content(page)).toHaveText("강한글");
});
