import type { CDPSession, Page } from "@playwright/test";
import { expect, stampsOff, test } from "./fixtures";

// Korean composition inside a label chip or a note-link chip, and right before / after one, must not drop or
// double a syllable (Formatted and Full modes).

interface Hook {
  getValue(): string;
  setValue(text: string): void;
  setSelection(from: number, to?: number): void;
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
const content = (page: Page) => page.locator(".editor-host .cm-content");

const ID = "01HZZZZZZZZZZZZZZZZZZZZZZZ";
const STEPS = ["ㅎ", "하", "한", "한ㄱ", "한그", "한글"] as const;

async function compose(cdp: CDPSession) {
  for (const step of STEPS)
    await cdp.send("Input.imeSetComposition", {
      text: step,
      selectionStart: step.length,
      selectionEnd: step.length,
    });
  await cdp.send("Input.insertText", { text: "한글" });
}

test.beforeEach(async ({ page }) => {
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

const cases = [
  { name: "label", text: "x [중요] y\n", chip: "[중요]", inside: 2 },
  {
    name: "note link",
    text: `x [[${ID}|링크]] y\n`,
    chip: `[[${ID}|링크]]`,
    inside: ID.length + 4,
  },
] as const;

for (const mode of ["formatted", "full"] as const) {
  for (const c of cases) {
    const start = c.text.indexOf(c.chip);
    const spots = [
      ["inside", start + c.inside],
      ["right before", start],
      ["right after", start + c.chip.length],
    ] as const;
    for (const [where, pos] of spots) {
      test(`${mode}: composing ${where} a ${c.name} chip keeps every syllable once`, async ({
        page,
        browserName,
      }) => {
        test.skip(
          browserName !== "chromium",
          "IME events are driven through the Chromium protocol",
        );
        await page.getByTestId(`mode-${mode}`).click();
        await expect(page.getByTestId(`mode-${mode}`)).toHaveAttribute("aria-pressed", "true");
        await ed(page, (h, a) => h.setValue(a as string), c.text);
        await content(page).focus();
        await ed(page, (h, a) => h.setSelection(a as number), pos);
        const cdp = await page.context().newCDPSession(page);
        await compose(cdp);
        await page.waitForTimeout(350);
        expect(await value(page)).toBe(c.text.slice(0, pos) + "한글" + c.text.slice(pos));
      });
    }
  }
}
