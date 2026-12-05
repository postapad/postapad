import type { Page } from "@playwright/test";
import { expect, test } from "./fixtures";

// Text-file embed: insert from the Format menu, edit the attached text in its box (Korean included), keep the host
// note byte-exact and keep the edit after a reload. The attachment is a separate file; the note only holds the link.

interface EditorHook {
  getValue(): string;
  setValue(text: string): void;
  setSelection(from: number, to?: number): void;
}
interface TestHook {
  ids(): string[];
  text(id: string): Promise<string>;
  blob(id: string, name: string): Promise<number[] | null>;
  blobNames(id: string): Promise<string[]>;
}
const value = (page: Page) =>
  page.evaluate(() =>
    (window as unknown as { __postapadEditor: EditorHook }).__postapadEditor.getValue(),
  );
const setValue = (page: Page, text: string) =>
  page.evaluate(
    (t) => (window as unknown as { __postapadEditor: EditorHook }).__postapadEditor.setValue(t),
    text,
  );
const caretAtEnd = (page: Page) =>
  page.evaluate(() => {
    const e = (window as unknown as { __postapadEditor: EditorHook }).__postapadEditor;
    e.setSelection(e.getValue().length);
  });
const attachment = (page: Page, name: string) =>
  page.evaluate(async (n) => {
    const h = (window as unknown as { __postapadTest: TestHook }).__postapadTest;
    const id = h.ids()[0]!;
    const b = await h.blob(id, n);
    return b ? new TextDecoder().decode(new Uint8Array(b)) : null;
  }, name);
const names = (page: Page) =>
  page.evaluate(() => {
    const h = (window as unknown as { __postapadTest: TestHook }).__postapadTest;
    return h.blobNames(h.ids()[0]!);
  });

const HOST = "# 메모\r\n\r\n앞 문단 **굵게**\r\n";
const FILE = "line one\r\n한글 둘째 줄\r\nno final newline";

for (const mode of ["formatted", "full"] as const) {
  test(`embed in ${mode} mode: insert, edit, Korean, round trip, reload`, async ({
    page,
    browserName,
  }) => {
    await page.addInitScript(() => {
      (window as unknown as { __postapadE2E: boolean }).__postapadE2E = true;
    });
    await page.goto("/");
    await page.waitForFunction(() => "__postapadEditor" in window);
    await page.getByTestId("new-note").click();
    await expect(page.locator(".editor-host .cm-content")).toHaveAttribute(
      "contenteditable",
      "true",
    );
    await page.getByTestId(`mode-${mode}`).click();
    const before = await value(page);
    await setValue(page, before + HOST);
    await caretAtEnd(page);
    const host = await value(page);

    // Reachable from the visible Format menu.
    const chooser = page.waitForEvent("filechooser");
    await page.getByRole("menuitem", { name: "Format" }).click();
    await page.getByRole("menuitem", { name: /Insert text file/ }).click();
    (await chooser).setFiles({
      name: "memo.txt",
      mimeType: "text/plain",
      buffer: Buffer.from(FILE, "utf8"),
    });

    const box = page.getByTestId("embed");
    await expect(box).toHaveCount(1);
    await expect(box).toHaveAttribute("data-state", "ready");
    await expect(box).toHaveAttribute("data-name", "memo.txt");
    expect(await names(page)).toEqual(["memo.txt"]);
    const withEmbed = await value(page);
    expect(withEmbed.startsWith(host)).toBe(true);
    expect(withEmbed).toContain("memo.txt");
    // The attachment holds the exact picked bytes (CRLF, no final newline).
    expect(await attachment(page, "memo.txt")).toBe(FILE);

    // Edit inline: Korean typed in the box lands in the attachment, never in the note.
    const inner = box.locator(".cm-content");
    await inner.click();
    await page.keyboard.press("Control+End");
    await page.keyboard.type("!");
    if (browserName === "chromium") {
      const cdp = await page.context().newCDPSession(page);
      for (const s of ["ㅎ", "하", "한", "한ㄱ", "한그", "한글"])
        await cdp.send("Input.imeSetComposition", {
          text: s,
          selectionStart: s.length,
          selectionEnd: s.length,
        });
      await cdp.send("Input.insertText", { text: "한글" });
    } else {
      await page.keyboard.insertText("한글");
    }
    await expect(inner).toContainText("한글");
    await expect.poll(() => attachment(page, "memo.txt")).toBe(FILE + "!한글");
    await expect(box).toHaveAttribute("data-state", "ready");
    // The host note is byte-for-byte what it was before the edit.
    expect(await value(page)).toBe(withEmbed);

    // Persists across a reload (host text and attachment).
    await page.reload();
    await page.waitForFunction(() => "__postapadEditor" in window);
    await page.getByTestId("note-title").first().click();
    await expect(page.getByTestId("embed")).toHaveAttribute("data-state", "ready");
    await expect(page.getByTestId("embed").locator(".cm-content")).toContainText("한글");
    expect(await value(page)).toBe(withEmbed);
    expect(await attachment(page, "memo.txt")).toBe(FILE + "!한글");

    // Switching mode keeps the stored text unchanged.
    await page.getByTestId("mode-markdown").click();
    expect(await value(page)).toBe(withEmbed);
  });
}
