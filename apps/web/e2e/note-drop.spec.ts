import type { Page } from "@playwright/test";
import { expect, test } from "./fixtures";

// Dragging a note from the sidebar into the editor inserts a link to it at the drop point: in Formatted and
// WYSIWYG views, as one undo step, never into the note itself; a dropped file still becomes an attachment.

interface Editor {
  getValue(): string;
  setValue(text: string): void;
}
interface Hook {
  setBody(id: string, body: string): Promise<void>;
  ids(): string[];
}
const value = (page: Page) =>
  page.evaluate(() =>
    (window as unknown as { __postapadEditor: Editor }).__postapadEditor.getValue(),
  );
const setValue = (page: Page, text: string) =>
  page.evaluate(
    (t) => (window as unknown as { __postapadEditor: Editor }).__postapadEditor.setValue(t),
    text,
  );
const content = (page: Page) => page.locator(".editor-host .cm-content");
const row = (page: Page, title: string) =>
  page.locator("[data-testid=note-row]").filter({ hasText: title });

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
  return id.toUpperCase();
}

// Playwright's WebKit does not run the native drag-and-drop sequence with custom drag data.
const WEBKIT_DND = "native drag and drop is not simulated in WebKit";

let alpha = "";

test.beforeEach(async ({ page }) => {
  await page.addInitScript(() => {
    (window as unknown as { __postapadE2E: boolean }).__postapadE2E = true;
  });
  await page.goto("/");
  await page.waitForFunction(() => "__postapadTest" in globalThis && "__postapadEditor" in window);
  alpha = await newNote(page, "# Alpha\n");
  await newNote(page, "# Beta\n");
  await expect.poll(() => value(page)).toBe("# Beta\n");
  await expect(content(page)).toHaveAttribute("contenteditable", "true");
});

for (const mode of ["formatted", "full"] as const) {
  test(`${mode} view: dropping a sidebar note links it at the drop point, one undo step`, async ({
    page,
    browserName,
  }) => {
    test.skip(browserName === "webkit", WEBKIT_DND);
    await page.getByTestId(`mode-${mode}`).click();
    await setValue(page, "# Beta\nfirst line\nsecond line\n");
    const line = content(page).locator(".cm-line").filter({ hasText: "first line" });
    // Just right of the line's last character, measured from the text itself (not from the far edge of the line box,
    // which is padding or a scroll gutter in some layouts).
    const at = await line.evaluate((el) => {
      const r = document.createRange();
      r.selectNodeContents(el);
      const text = r.getBoundingClientRect();
      const box = el.getBoundingClientRect();
      return { x: Math.min(text.right - box.left + 8, box.width - 2), y: box.height / 2 };
    });
    await row(page, "Alpha").dragTo(line, { targetPosition: at });
    await expect
      .poll(() => value(page))
      .toBe(`# Beta\nfirst line[[${alpha}|Alpha]]\nsecond line\n`);
    await page.keyboard.press("Control+z");
    await expect.poll(() => value(page)).toBe("# Beta\nfirst line\nsecond line\n");
  });
}

test("a note dropped on itself is refused with a message", async ({ page, browserName }) => {
  test.skip(browserName === "webkit", WEBKIT_DND);
  const line = content(page).locator(".cm-line").first();
  await row(page, "Beta").dragTo(line);
  await expect(page.getByText("A note cannot link to itself")).toBeVisible();
  await expect.poll(() => value(page)).toBe("# Beta\n");
});

test("a dropped file still becomes an attachment", async ({ page }) => {
  const handle = await page.evaluateHandle(() => {
    const dt = new DataTransfer();
    dt.items.add(new File([new Uint8Array([1, 2, 3])], "dropped.bin"));
    return dt;
  });
  await page.dispatchEvent(".editor-host", "drop", { dataTransfer: handle });
  await expect.poll(() => value(page)).toContain("dropped.bin");
});
