// The editor's right-click menu while AI is on (Chromium only; no AI request is made): Cut, Copy, Paste and Select all
// act on the editor (one undo step each), and the menu only replaces the browser's menu when "Show AI in the note
// context menu" is on.
import type { Page } from "@playwright/test";
import { expect, stampsOff, test } from "./fixtures";

const KEY = "postapad:settings";
interface EditorHook {
  getValue(): string;
  setValue(text: string): void;
  setSelection(from: number, to?: number): void;
}
const hook = (page: Page) => ({
  value: () =>
    page.evaluate(() =>
      (window as unknown as { __postapadEditor: EditorHook }).__postapadEditor.getValue(),
    ),
  select: (from: number, to?: number) =>
    page.evaluate(
      ([f, t]) =>
        (window as unknown as { __postapadEditor: EditorHook }).__postapadEditor.setSelection(
          f as number,
          t as number | undefined,
        ),
      [from, to],
    ),
});
const content = (page: Page) => page.locator(".editor-host .cm-content");

async function start(page: Page, contextMenu: boolean): Promise<void> {
  await stampsOff(page);
  await page.addInitScript(
    ({ k, ai }: { k: string; ai: unknown }) => {
      (window as unknown as { __postapadE2E: boolean }).__postapadE2E = true;
      if (sessionStorage.getItem("seeded")) return;
      sessionStorage.setItem("seeded", "1");
      const cur = JSON.parse(localStorage.getItem(k) ?? "{}") as Record<string, unknown>;
      localStorage.setItem(k, JSON.stringify({ ...cur, ai }));
    },
    {
      k: KEY,
      ai: {
        enabled: true,
        providers: [
          {
            id: "p1",
            name: "Fake",
            kind: "openai-compatible",
            baseUrl: "https://llm.example.test",
          },
        ],
        quickAccess: { contextMenu, selection: false },
      },
    },
  );
  await page.goto("/");
  await page.waitForFunction(() => "__postapadTest" in globalThis && "__postapadEditor" in window);
  await page.getByTestId("new-note").click();
  await expect(content(page)).toHaveAttribute("contenteditable", "true");
}

test.beforeEach(({ browserName }) => {
  test.skip(browserName !== "chromium", "Chromium only");
});

test("cut, copy, paste and select all work from the menu and undo in one step", async ({
  page,
  context,
}) => {
  await context.grantPermissions(["clipboard-read", "clipboard-write"]);
  await start(page, true);
  const ed = hook(page);
  await page.evaluate(() =>
    (window as unknown as { __postapadEditor: EditorHook }).__postapadEditor.setValue(
      "hello world",
    ),
  );
  await ed.select(0, 5);
  await content(page).click({ button: "right" });
  await expect(page.getByTestId("editor-ai-menu")).toBeVisible();
  await page.getByTestId("editor-menu-copy").click();
  await expect.poll(() => page.evaluate(() => navigator.clipboard.readText())).toBe("hello");
  expect(await ed.value()).toBe("hello world");

  await ed.select(0, 5);
  await content(page).click({ button: "right" });
  await page.getByTestId("editor-menu-cut").click();
  await expect.poll(() => ed.value()).toBe(" world");

  await ed.select(6);
  await content(page).click({ button: "right" });
  await page.getByTestId("editor-menu-paste").click();
  await expect.poll(() => ed.value()).toBe(" worldhello");

  await page.keyboard.press("Control+z");
  await expect.poll(() => ed.value()).toBe(" world");

  await content(page).click({ button: "right" });
  await page.getByTestId("editor-menu-selectAll").click();
  await page.keyboard.press("Delete");
  await expect.poll(() => ed.value()).toBe("");
});

test("a refused clipboard shows a message instead of failing silently", async ({ page }) => {
  await start(page, true);
  await page.evaluate(() => {
    Object.defineProperty(navigator, "clipboard", {
      value: {
        readText: () => Promise.reject(new Error("no")),
        writeText: () => Promise.reject(new Error("no")),
      },
    });
  });
  await content(page).click({ button: "right" });
  await page.getByTestId("editor-menu-paste").click();
  await expect(page.getByText("did not allow pasting")).toBeVisible();
});

test("with the context-menu setting off the browser's own menu is not replaced", async ({
  page,
}) => {
  await start(page, false);
  const prevented = await page.evaluate(
    () =>
      new Promise<boolean>((resolve) => {
        const el = document.querySelector(".editor-host .cm-content")!;
        const ev = new MouseEvent("contextmenu", { bubbles: true, cancelable: true });
        el.dispatchEvent(ev);
        resolve(ev.defaultPrevented);
      }),
  );
  expect(prevented).toBe(false);
  await expect(page.getByTestId("editor-ai-menu")).toHaveCount(0);
});
