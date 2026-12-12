// "Edit one note in several windows at once": typing in the first window while a second window joins the note (the
// first one starts hosting and its editor is rebound) never drops, doubles or reorders a keystroke.
import type { Page } from "@playwright/test";
import { expect, test } from "./fixtures";

const call = (page: Page, name: string, arg?: unknown): Promise<unknown> =>
  page.evaluate(
    ([n, a]) =>
      (globalThis as unknown as { __postapadTest: Record<string, (x?: unknown) => unknown> })
        .__postapadTest[n as string]!(a),
    [name, arg],
  );
const ids = async (page: Page) => (await call(page, "ids")) as string[];
const text = async (page: Page, id: string) => (await call(page, "text", id)) as string;
const content = (page: Page) => page.locator(".editor-host .cm-content");
const editorValue = (page: Page) =>
  page.evaluate(() =>
    (window as unknown as { __postapadEditor: { getValue(): string } }).__postapadEditor.getValue(),
  );
const body = (full: string) => full.replace(/^---\r?\n[\s\S]*?\r?\n---\r?\n/, "");

async function open(page: Page): Promise<void> {
  await page.addInitScript(() => {
    (window as unknown as { __postapadE2E: boolean }).__postapadE2E = true;
    let s: Record<string, unknown> = {};
    try {
      s = JSON.parse(localStorage.getItem("postapad:settings") ?? "{}") as Record<string, unknown>;
    } catch {
      // a fresh profile
    }
    localStorage.setItem("postapad:settings", JSON.stringify({ ...s, windowsShareNotes: true }));
  });
  await page.goto("/");
  await page.waitForFunction(() => "__postapadTest" in globalThis && "__postapadEditor" in window);
}

for (const mode of ["markdown", "full"] as const) {
  test(`${mode}: the first window keeps typing while a second one joins`, async ({
    page,
    context,
  }) => {
    await open(page);
    await page.getByTestId("new-note").click();
    await expect(content(page)).toHaveAttribute("contenteditable", "true");
    await page.getByTestId(`mode-${mode}`).click();
    const id = (await ids(page))[0]!;
    await content(page).click();
    await page.keyboard.type("alpha", { delay: 0 });
    await expect.poll(async () => body(await text(page, id))).toBe("alpha");
    const second = await context.newPage();
    await open(second);
    // The first window types without a pause from before the join until well after it.
    const typing = (async () => {
      for (let i = 0; i < 40; i++) await page.keyboard.type("ab", { delay: 0 });
    })();
    await second.getByTestId("note-row").first().click();
    await typing;
    const want = "alpha" + "ab".repeat(40);
    await expect(page.getByTestId("shared-windows-chip")).toHaveText("Also open in 1 other window");
    await expect.poll(() => editorValue(page)).toContain(want);
    expect(body(await editorValue(page))).toBe(want);
    await expect.poll(async () => body(await editorValue(second))).toBe(want);
    await expect.poll(async () => body(await text(page, id))).toBe(want);
    // And right after the join, Backspace with no pause removes exactly what it should.
    for (let i = 0; i < 6; i++) await page.keyboard.press("Backspace");
    await page.keyboard.type("Z", { delay: 0 });
    const after = "alpha" + "ab".repeat(37) + "Z";
    await expect.poll(async () => body(await editorValue(second))).toBe(after);
    expect(body(await editorValue(page))).toBe(after);
  });
}

test("the joining window keeps what it types while it joins", async ({ page, context }) => {
  await open(page);
  await page.getByTestId("new-note").click();
  await expect(content(page)).toHaveAttribute("contenteditable", "true");
  const id = (await ids(page))[0]!;
  await content(page).click();
  await page.keyboard.type("alpha", { delay: 0 });
  await expect.poll(async () => body(await text(page, id))).toBe("alpha");
  const second = await context.newPage();
  await open(second);
  await second.getByTestId("note-row").first().click();
  await expect(content(second)).toHaveAttribute("contenteditable", "true");
  await content(second).click();
  await second.keyboard.press("Control+End");
  for (let i = 0; i < 30; i++) await second.keyboard.type("xy", { delay: 0 });
  const want = "alpha" + "xy".repeat(30);
  await expect(second.getByTestId("shared-windows-chip")).toHaveText("Also open in 1 other window");
  await expect.poll(async () => body(await editorValue(page))).toBe(want);
  expect(body(await editorValue(second))).toBe(want);
  await expect.poll(async () => body(await text(page, id))).toBe(want);
});
