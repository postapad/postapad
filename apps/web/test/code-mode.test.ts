// Whole-note code mode: the `code` key reading, the toggle patch (byte-exact) and the typing-key handler.
import { describe, expect, it, vi } from "vitest";
import { updateMetadata } from "@postapad/core";
import { codeModeOf, codeTogglePatch, isCodeText } from "../src/editor/code-mode";
import { createTypingKeyHandler, runFormat } from "../src/editor/typing-keys";
import type { EditorAdapter } from "../src/editor/adapter";

const ID = "01J00000000000000000000000";
const fm = (extra: string, eol = "\n") => `---${eol}id: ${ID}${eol}${extra}---${eol}`;

describe("codeModeOf", () => {
  it("reads false, true and a language id; an invalid or empty value is not code", () => {
    expect(codeModeOf(fm("") + "x")).toBe(false);
    expect(codeModeOf(fm("code: true\n") + "x")).toBe(true);
    expect(codeModeOf(fm("code: python\n") + "x")).toBe("python");
    expect(codeModeOf(fm("code: false\n"))).toBe(false);
    expect(codeModeOf(fm('code: ""\n'))).toBe(false);
    expect(isCodeText(fm("code: 5\n") + "x")).toBe(false);
    expect(isCodeText("no frontmatter")).toBe(false);
  });
  it("works on the frontmatter prefix alone", () => {
    expect(isCodeText(fm("code: true\n"))).toBe(true);
  });
});

describe("codeTogglePatch", () => {
  it("adds `code: true` keeping every other byte (CRLF, Korean body)", () => {
    const lines = (...l: string[]) => l.join("\r\n");
    const text = lines("---", `id: ${ID}`, "title: 노트", "---", "한글 본문", "");
    const next = updateMetadata(text, codeTogglePatch(text));
    expect(next).toBe(
      lines("---", `id: ${ID}`, "title: 노트", "code: true", "---", "한글 본문", ""),
    );
    expect(isCodeText(next)).toBe(true);
  });
  it("removes the key again, also with a language id", () => {
    for (const v of ["true", "python"]) {
      const text = fm(`code: ${v}\n`) + "print(1)\n";
      const next = updateMetadata(text, codeTogglePatch(text));
      expect(next).toBe(fm("") + "print(1)\n");
    }
  });
});

function fakeEditor(code: boolean) {
  const applyEdit = vi.fn();
  const ed = {
    isCodeMode: () => code,
    isComposing: () => false,
    getLineView: () => "- item",
    getSelection: () => ({ from: 6, to: 6 }),
    applyEdit,
    focus: vi.fn(),
  } as unknown as EditorAdapter;
  return { ed, applyEdit };
}
const key = (init: Partial<KeyboardEvent>) => {
  const e = {
    key: "",
    code: "",
    ctrlKey: false,
    metaKey: false,
    altKey: false,
    shiftKey: false,
    isComposing: false,
    keyCode: 0,
    defaultPrevented: false,
    ...init,
    preventDefault() {
      this.defaultPrevented = true;
    },
    stopPropagation() {},
  };
  return e as unknown as KeyboardEvent;
};

describe("typing keys in code mode", () => {
  const handler = createTypingKeyHandler({ mac: () => false, readOnly: () => false });
  it("Enter does not continue a list, Ctrl+B does not format", () => {
    const code = fakeEditor(true);
    const enter = key({ key: "Enter" });
    handler(enter, code.ed);
    expect(enter.defaultPrevented).toBe(false);
    const bold = key({ key: "b", code: "KeyB", ctrlKey: true });
    handler(bold, code.ed);
    expect(bold.defaultPrevented).toBe(false);
    expect(code.applyEdit).not.toHaveBeenCalled();
  });
  it("a Markdown note still continues the list", () => {
    const md = fakeEditor(false);
    const enter = key({ key: "Enter" });
    handler(enter, md.ed);
    expect(enter.defaultPrevented).toBe(true);
    expect(md.applyEdit).toHaveBeenCalledOnce();
  });
  it("runFormat does nothing in code mode", async () => {
    const code = fakeEditor(true);
    await runFormat(code.ed, "bold");
    expect(code.applyEdit).not.toHaveBeenCalled();
  });
});
