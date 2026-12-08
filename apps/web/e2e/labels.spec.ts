import type { Page } from "@playwright/test";
import { expect, stampsOff, test } from "./fixtures";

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
const setValue = (page: Page, text: string) => ed(page, (h, a) => h.setValue(a as string), text);
const select = (page: Page, from: number, to = from) =>
  ed(page, (h, a) => h.setSelection((a as number[])[0]!, (a as number[])[1]), [from, to]);
const content = (page: Page) => page.locator(".editor-host .cm-content");
const type = (page: Page, text: string) => page.keyboard.type(text, { delay: 30 });
const chip = (page: Page) => page.locator(".cm-formatted .cm-md-label");

test.beforeEach(async ({ page }) => {
  await stampsOff(page);
  await page.addInitScript(() => {
    (window as unknown as { __postapadE2E: boolean }).__postapadE2E = true;
  });
  await page.goto("/");
  await expect(content(page)).toBeVisible();
  await page.waitForFunction(() => "__postapadEditor" in window);
  // The editor is bound to stored notes: open a fresh note to type into.
  await page.getByTestId("new-note").click();
  await expect(content(page)).toHaveAttribute("contenteditable", "true");
  // The new note focuses the editor (caret at its end) on the turn after it turns editable: wait for that, so it
  // cannot move a caret a test sets.
  await expect(content(page)).toBeFocused();
});

test("Ctrl+Shift+1 inserts the first label, shown as a chip once the caret leaves it", async ({
  page,
}) => {
  await content(page).click();
  await type(page, "할 일 ");
  await page.keyboard.press("Control+Shift+Digit1");
  expect(await value(page)).toBe("할 일 [중요]");
  await type(page, " 끝");
  expect(await value(page)).toBe("할 일 [중요] 끝");
  await expect(chip(page)).toHaveText("중요"); // brackets hidden
  await expect(chip(page)).toHaveClass(/cm-md-label-red/);
  await page.keyboard.press("Control+Shift+Digit2");
  expect(await value(page)).toBe("할 일 [중요] 끝[긴급]");
  await page.keyboard.press("ControlOrMeta+z"); // one undo step per insert
  expect(await value(page)).toBe("할 일 [중요] 끝");
  await page.keyboard.press("Control+Shift+Digit9"); // no ninth label defined: nothing happens
  expect(await value(page)).toBe("할 일 [중요] 끝");
});

test("resolve wraps the label in ~~ and reopening removes only that pair; one undo each", async ({
  page,
}) => {
  const text = "---\nid: 01J0000000000000000000000\n---\n앞 [긴급] 뒤 [중요]\n";
  await setValue(page, text);
  await select(page, text.indexOf("[긴급]") + 2);
  const run = async () => {
    await page.getByRole("menuitem", { name: "Labels" }).click();
    await page.getByRole("menuitem", { name: /Resolve or reopen/ }).click();
  };
  await run();
  const resolved = text.replace("[긴급]", "~~[긴급]~~");
  expect(await value(page)).toBe(resolved);
  await page.mouse.click(1, 1); // leave the label
  await select(page, resolved.length);
  await expect(page.locator(".cm-md-label-done")).toHaveCount(1);
  await select(page, resolved.indexOf("[긴급]") + 2);
  await run();
  expect(await value(page)).toBe(text);
  await page.keyboard.press("ControlOrMeta+z");
  expect(await value(page)).toBe(resolved);
});

test("a Korean label name typed by hand is a chip; undefined names stay text", async ({ page }) => {
  await setValue(page, "[확인] 그리고 [없음] 그리고 `[중요]`\n");
  await select(page, 38);
  await expect(chip(page)).toHaveCount(1);
  await expect(chip(page)).toHaveText("확인");
  await expect(chip(page)).toHaveClass(/cm-md-label-blue/);
});

test("the label chord during a composition waits for the commit (simulated events)", async ({
  page,
}) => {
  await content(page).click();
  await type(page, "abc");
  await page.evaluate(() =>
    document
      .querySelector(".editor-host .cm-content")!
      .dispatchEvent(new CompositionEvent("compositionstart", { bubbles: true, data: "" })),
  );
  await page.keyboard.press("Control+Shift+Digit1");
  expect(await value(page)).toBe("abc");
  await page.evaluate(() =>
    document
      .querySelector(".editor-host .cm-content")!
      .dispatchEvent(new CompositionEvent("compositionend", { bubbles: true, data: "" })),
  );
  await expect.poll(() => value(page)).toBe("abc[중요]");
});

test("real IME composition (Chromium): the chord commits the syllable first, nothing lost or doubled", async ({
  page,
  browserName,
}) => {
  test.skip(browserName !== "chromium", "IME events are driven through the DevTools protocol");
  const cdp = await page.context().newCDPSession(page);
  await content(page).click();
  await type(page, "다음 ");
  for (const step of ["ㅎ", "하", "한"])
    await cdp.send("Input.imeSetComposition", {
      text: step,
      selectionStart: step.length,
      selectionEnd: step.length,
    });
  await page.keyboard.press("Control+Shift+Digit1");
  await expect.poll(() => value(page)).toBe("다음 한[중요]");
});

test("the label dialog adds, renames, recolors and reorders; notes are not rewritten", async ({
  page,
}) => {
  await setValue(page, "[중요] 메모\n");
  await page.getByRole("menuitem", { name: "Labels" }).click();
  await page.getByRole("menuitem", { name: /Edit label definitions/ }).click();
  const dialog = page.getByTestId("labels-dialog");
  await expect(dialog).toBeVisible();
  await dialog.getByTestId("label-new-name").fill("나중에");
  await dialog.getByTestId("label-add").click();
  await expect(dialog.getByTestId("label-def")).toHaveCount(4);
  // Duplicate is refused with a message.
  await dialog.getByTestId("label-new-name").fill("긴급");
  await dialog.getByTestId("label-add").click();
  await expect(dialog.getByTestId("label-error")).not.toBeEmpty();
  // Reorder: the new label moves to slot 1; recolor it.
  await dialog.getByTestId("label-def").nth(3).getByTestId("label-up").click();
  await dialog.getByTestId("label-def").nth(2).getByTestId("label-up").click();
  await dialog.getByTestId("label-def").nth(1).getByTestId("label-up").click();
  await expect(dialog.getByTestId("label-name").first()).toHaveValue("나중에");
  await dialog.getByTestId("label-color").first().selectOption("green");
  // Rename 중요 (now slot 2): the note text is untouched.
  const name = dialog.getByTestId("label-name").nth(1);
  await name.fill("핵심");
  await name.press("Enter");
  expect(await value(page)).toBe("[중요] 메모\n");
  await page.keyboard.press("Escape");
  await expect(dialog).toBeHidden();
  await content(page).click();
  await page.keyboard.press("Control+Shift+Digit1");
  expect(await value(page)).toContain("[나중에]");
});

const resolveBtn = (page: Page) => page.locator(".cm-label-resolve-btn");

test("Ctrl+Shift+Enter resolves and reopens the label at the caret; one undo each", async ({
  page,
}) => {
  const text = "---\nid: 01J0000000000000000000000\n---\n앞 [긴급] 한글 뒤\n";
  await setValue(page, text);
  await content(page).focus();
  await select(page, text.indexOf("[긴급]") + 2);
  await page.keyboard.press("Control+Shift+Enter");
  const resolved = text.replace("[긴급]", "~~[긴급]~~");
  expect(await value(page)).toBe(resolved);
  await page.keyboard.press("Control+Shift+Enter");
  expect(await value(page)).toBe(text);
  await page.keyboard.press("ControlOrMeta+z");
  expect(await value(page)).toBe(resolved);
  await page.keyboard.press("ControlOrMeta+z");
  expect(await value(page)).toBe(text);
});

test("the same chord flips the checkbox of a task line without a label under the caret", async ({
  page,
}) => {
  const text = "---\nid: 01J0000000000000000000000\n---\n- [ ] 할 일 [긴급]\n";
  await setValue(page, text);
  await content(page).focus();
  await select(page, text.indexOf("할 일"));
  await page.keyboard.press("Control+Shift+Enter");
  expect(await value(page)).toBe(text.replace("[ ]", "[x]"));
  await page.keyboard.press("Control+Shift+Enter");
  expect(await value(page)).toBe(text);
  await page.keyboard.press("ControlOrMeta+z");
  expect(await value(page)).toBe(text.replace("[ ]", "[x]"));
});

test("a Resolve / Reopen button appears next to the label at the caret and toggles it", async ({
  page,
}) => {
  const text = "---\nid: 01J0000000000000000000000\n---\n앞 [긴급] 한글 뒤\n";
  await setValue(page, text);
  await content(page).focus();
  await select(page, text.indexOf("한글"));
  await select(page, text.indexOf("[긴급]") + 2);
  await expect(resolveBtn(page)).toHaveText("Resolve");
  await resolveBtn(page).click();
  const resolved = text.replace("[긴급]", "~~[긴급]~~");
  expect(await value(page)).toBe(resolved);
  await expect(resolveBtn(page)).toHaveText("Reopen");
  await resolveBtn(page).click();
  expect(await value(page)).toBe(text);
  await page.keyboard.press("ControlOrMeta+z");
  expect(await value(page)).toBe(resolved);
  await select(page, resolved.indexOf("뒤"));
  await expect(resolveBtn(page)).toHaveCount(0);
});

test("the button is hidden and nothing is edited while composing; the commit runs the chord", async ({
  page,
}) => {
  const text = "---\nid: 01J0000000000000000000000\n---\n[긴급]\n";
  await setValue(page, text);
  await content(page).focus();
  await select(page, text.indexOf("[긴급]") + 2);
  await expect(resolveBtn(page)).toHaveCount(1);
  await page.evaluate(() =>
    document
      .querySelector(".editor-host .cm-content")!
      .dispatchEvent(new CompositionEvent("compositionstart", { bubbles: true, data: "" })),
  );
  await page.keyboard.press("Control+Shift+Enter");
  expect(await value(page)).toBe(text);
  await page.evaluate(() =>
    document
      .querySelector(".editor-host .cm-content")!
      .dispatchEvent(new CompositionEvent("compositionend", { bubbles: true, data: "" })),
  );
  await expect.poll(() => value(page)).toBe(text.replace("[긴급]", "~~[긴급]~~"));
});

test("real IME composition (Chromium) right before a label: the chord commits the syllable once; the glued label stays open", async ({
  page,
  browserName,
}) => {
  test.skip(browserName !== "chromium", "IME events are driven through the DevTools protocol");
  const text = "---\nid: 01J0000000000000000000000\n---\n[긴급]\n";
  await setValue(page, text);
  await content(page).focus();
  await select(page, text.indexOf("[긴급]"));
  const cdp = await page.context().newCDPSession(page);
  for (const step of ["ㅎ", "하", "한"])
    await cdp.send("Input.imeSetComposition", {
      text: step,
      selectionStart: step.length,
      selectionEnd: step.length,
    });
  // `한~~[긴급]~~` would not be strikethrough (GFM flanking: a letter right before `~~`), so resolving leaves the
  // text unchanged: the syllable is kept exactly once and the label stays open (docs/FORMAT.md 6.2).
  await page.keyboard.press("Control+Shift+Enter");
  await expect.poll(() => value(page)).toBe("---\nid: 01J0000000000000000000000\n---\n한[긴급]\n");
});

test("the button shows only with the caret inside a label, not at its edge; the chord still reaches the edge", async ({
  page,
}) => {
  await content(page).click();
  await type(page, "할 일 ");
  await page.keyboard.press("Control+Shift+Digit1");
  expect(await value(page)).toBe("할 일 [중요]");
  // Right after inserting a label the caret touches its end: no button pops up.
  await expect(resolveBtn(page)).toHaveCount(0);
  await page.keyboard.press("Control+Shift+Enter");
  expect(await value(page)).toBe("할 일 ~~[중요]~~");
  await expect(resolveBtn(page)).toHaveCount(0);
  await select(page, "할 일 ~~[중".length);
  await expect(resolveBtn(page)).toHaveText("Reopen");
  await select(page, "할 일 ".length);
  await expect(resolveBtn(page)).toHaveCount(0);
});

test("a label inside a larger strikethrough: no button, and the chord changes nothing (not even the checkbox)", async ({
  page,
}) => {
  const text = "---\nid: 01J0000000000000000000000\n---\n- [ ] ~~할 [긴급] 일~~\n";
  await setValue(page, text);
  await content(page).focus();
  await select(page, text.indexOf("[긴급]") + 2);
  await expect(chip(page)).toHaveCount(1);
  await expect(resolveBtn(page)).toHaveCount(0);
  await page.keyboard.press("Control+Shift+Enter");
  await page.waitForTimeout(100);
  expect(await value(page)).toBe(text);
});

test("the button is not in the Tab order: Esc then Tab leaves the editor as it does away from a label", async ({
  page,
}) => {
  const text = "---\nid: 01J0000000000000000000000\n---\n앞 [긴급] 뒤\n";
  await setValue(page, text);
  const escTab = async (at: number, buttons: number) => {
    await content(page).focus();
    await select(page, at);
    await expect(resolveBtn(page)).toHaveCount(buttons);
    await page.keyboard.press("Escape");
    await page.keyboard.press("Tab");
    return page.evaluate(() => {
      const a = document.activeElement;
      if (!a || a === document.body) return "body";
      if (a.closest(".cm-editor")) return `editor ${a.className}`;
      return `${a.tagName} ${a.getAttribute("aria-label") ?? a.textContent ?? ""}`;
    });
  };
  const away = await escTab(text.indexOf("뒤"), 0);
  expect(away).not.toMatch(/^editor/);
  expect(await escTab(text.indexOf("[긴급]") + 2, 1)).toBe(away);
  expect(await value(page)).toBe(text);
});

test("WYSIWYG view: the button resolves and reopens the label the caret is in", async ({
  page,
}) => {
  await page.getByTestId("mode-full").click();
  await expect(page.locator(".cm-full")).toHaveCount(1);
  const text = "---\nid: 01J0000000000000000000000\n---\n앞 [긴급] 뒤\n";
  await setValue(page, text);
  await content(page).focus();
  await select(page, text.indexOf("[긴급]") + 2);
  await expect(resolveBtn(page)).toHaveText("Resolve");
  await resolveBtn(page).click();
  const resolved = text.replace("[긴급]", "~~[긴급]~~");
  expect(await value(page)).toBe(resolved);
  await expect(resolveBtn(page)).toHaveText("Reopen");
  await resolveBtn(page).click();
  expect(await value(page)).toBe(text);
});

test("real IME composition (Chromium) inside a label: the button hides, no syllable is dropped or doubled", async ({
  page,
  browserName,
}) => {
  test.skip(browserName !== "chromium", "IME events are driven through the DevTools protocol");
  const text = "---\nid: 01J0000000000000000000000\n---\n[긴급] 뒤\n";
  await setValue(page, text);
  await content(page).focus();
  await select(page, text.indexOf("[긴급]") + 2);
  await expect(resolveBtn(page)).toHaveCount(1);
  const cdp = await page.context().newCDPSession(page);
  for (const step of ["ㅎ", "하", "한"]) {
    await cdp.send("Input.imeSetComposition", {
      text: step,
      selectionStart: step.length,
      selectionEnd: step.length,
    });
    await expect(resolveBtn(page)).toHaveCount(0);
  }
  await cdp.send("Input.insertText", { text: "한" });
  await expect.poll(() => value(page)).toBe(text.replace("[긴급]", "[긴한급]"));
  await page.waitForTimeout(100);
  await expect(resolveBtn(page)).toHaveCount(0); // "[긴한급]" is no label
  expect(await value(page)).toBe(text.replace("[긴급]", "[긴한급]"));
});
