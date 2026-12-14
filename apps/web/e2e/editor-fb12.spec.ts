import type { Page } from "@playwright/test";
import { expect, stampsOff, test } from "./fixtures";

// Tab / Shift+Tab on a heading line change its level; a note-link chip selected as a whole copies and cuts as its
// stored text.

interface Hook {
  getValue(): string;
  setValue(text: string): void;
  setSelection(from: number, to?: number): void;
  getSelection(): { from: number; to: number };
}
const ed = <T>(page: Page, fn: (h: Hook, a: unknown) => T, arg?: unknown) =>
  page.evaluate(
    ([src, a]) =>
      new Function("h", "a", `return (${src})(h, a)`)(
        (window as unknown as { __postapadEditor: Hook }).__postapadEditor,
        a,
      ) as T,
    [fn.toString(), arg] as [string, unknown],
  );
const value = (page: Page) => ed(page, (h) => h.getValue());
const setValue = (page: Page, text: string) => ed(page, (h, a) => h.setValue(a as string), text);
const content = (page: Page) => page.locator(".editor-host .cm-content");
const ID = "01HZZZZZZZZZZZZZZZZZZZZZZZ";
const LINK = `[[${ID}|see this]]`;

test.beforeEach(async ({ page, context, browserName }) => {
  // WebKit has no clipboard permission to grant; the copy test below runs on Chromium only.
  if (browserName === "chromium")
    await context.grantPermissions(["clipboard-read", "clipboard-write"]);
  await stampsOff(page);
  await page.addInitScript(() => {
    (window as unknown as { __postapadE2E: boolean }).__postapadE2E = true;
  });
  await page.goto("/");
  await expect(content(page)).toBeVisible();
  await page.waitForFunction(() => "__postapadEditor" in window);
  await page.getByTestId("new-note").click();
  await expect(content(page)).toHaveAttribute("contenteditable", "true");
});

test("Tab and Shift+Tab change the heading level, one undo step each", async ({ page }) => {
  await setValue(page, "## x\nbody");
  await content(page).focus(); // focus first: in WebKit a native focus() after a programmatic selection moves the caret
  await ed(page, (h) => h.setSelection(4));
  await expect.poll(() => ed(page, (h) => h.getSelection())).toEqual({ from: 4, to: 4 });
  await page.keyboard.press("Tab");
  await expect.poll(() => value(page)).toBe("### x\nbody");
  await page.keyboard.press("Shift+Tab");
  await page.keyboard.press("Shift+Tab");
  await expect.poll(() => value(page)).toBe("# x\nbody");
  await page.keyboard.press("Control+z");
  await expect.poll(() => value(page)).toBe("## x\nbody");
});

test("a selected note-link chip copies and cuts as its link text in Rich text mode", async ({
  page,
  browserName,
}) => {
  test.skip(browserName !== "chromium", "needs the clipboard permission");
  await page.getByTestId("mode-full").click();
  await expect(page.getByTestId("mode-full")).toHaveAttribute("aria-pressed", "true");
  await setValue(page, `first ${LINK} end\nsecond\n`);
  const chip = page.locator(".cm-md-notelink").first();
  await expect(chip).toBeVisible();
  await chip.click();
  await page.keyboard.press("Control+c");
  await expect.poll(() => page.evaluate(() => navigator.clipboard.readText())).toBe(LINK);
  expect(await value(page)).toBe(`first ${LINK} end\nsecond\n`);
  // paste elsewhere: end of the second line
  await ed(page, (h) =>
    h.setSelection(`first ${"[[01HZZZZZZZZZZZZZZZZZZZZZZZ|see this]]"} end\nsecond`.length),
  );
  await page.keyboard.press("Control+v");
  await expect.poll(() => value(page)).toBe(`first ${LINK} end\nsecond${LINK}\n`);
  // cut the first chip: removed as one edit
  await chip.click();
  await page.keyboard.press("Control+x");
  await expect.poll(() => value(page)).toBe(`first  end\nsecond${LINK}\n`);
  await page.keyboard.press("Control+z");
  await expect.poll(() => value(page)).toBe(`first ${LINK} end\nsecond${LINK}\n`);
});

test("WebKit: a selected note-link chip copies, pastes and cuts as its link text without clipboard permission", async ({
  page,
  browserName,
}) => {
  test.skip(browserName !== "webkit", "Chromium runs the real clipboard test above");
  await page.getByTestId("mode-full").click();
  await expect(page.getByTestId("mode-full")).toHaveAttribute("aria-pressed", "true");
  await setValue(page, `first ${LINK} end\nsecond\n`);
  const chip = page.locator(".cm-md-notelink").first();
  await expect(chip).toBeVisible();
  await chip.click();
  // Dispatch the clipboard events on the editor content with a DataTransfer; the editor writes the
  // copied text into it, so no clipboard permission is needed.
  const clip = (type: "copy" | "cut" | "paste", text = "") =>
    page.evaluate(
      ([kind, payload]) => {
        const dt = new DataTransfer();
        if (kind === "paste") dt.setData("text/plain", payload);
        const target = document.querySelector(".editor-host .cm-content") as HTMLElement;
        target.dispatchEvent(
          new ClipboardEvent(kind, { clipboardData: dt, bubbles: true, cancelable: true }),
        );
        return dt.getData("text/plain");
      },
      [type, text] as [string, string],
    );
  expect(await clip("copy")).toBe(LINK);
  expect(await value(page)).toBe(`first ${LINK} end\nsecond\n`);
  // paste at the end of the second line
  await ed(page, (h) =>
    h.setSelection(`first ${"[[01HZZZZZZZZZZZZZZZZZZZZZZZ|see this]]"} end\nsecond`.length),
  );
  await clip("paste", LINK);
  await expect.poll(() => value(page)).toBe(`first ${LINK} end\nsecond${LINK}\n`);
  // cut the first chip: removed as one edit
  await chip.click();
  expect(await clip("cut")).toBe(LINK);
  await expect.poll(() => value(page)).toBe(`first  end\nsecond${LINK}\n`);
  await page.keyboard.press("Control+z");
  await expect.poll(() => value(page)).toBe(`first ${LINK} end\nsecond${LINK}\n`);
});

for (const mode of ["formatted", "full"] as const) {
  test(`bold closed right before a Korean particle is drawn bold in ${mode} mode`, async ({
    page,
  }) => {
    await page.getByTestId(`mode-${mode}`).click();
    await expect(page.getByTestId(`mode-${mode}`)).toHaveAttribute("aria-pressed", "true");
    const text = "**대화형 정리 증명기(Interactive Theorem Prover, ITP)**이자\nnext";
    await setValue(page, text);
    await ed(page, (h, n) => h.setSelection(n as number), text.length); // caret away from the bold text
    await expect(page.locator(".cm-md-strong").first()).toContainText("Interactive Theorem Prover");
    expect(await value(page)).toBe(text); // display only: the stored text is unchanged
  });
}
