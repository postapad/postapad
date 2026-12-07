// Whole-note code mode: the `code` key reading, the toggle patch (byte-exact) and the typing-key handler.
import { describe, expect, it, vi } from "vitest";
import { updateMetadata } from "@postapad/core";
import { codeModeOf, codeTogglePatch, isCodeText, markdownBodyOf } from "../src/editor/code-mode";
import { createTypingKeyHandler, runFormat } from "../src/editor/typing-keys";
import type { EditorAdapter } from "../src/editor/adapter";
import { runLabelInsert, runLabelToggle } from "../src/labels/run";
import { indexText, type NoteEntry } from "../src/notes/model";
import { scanNote } from "../src/views/aggregate";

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
    isLinkListOpen: () => false,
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
    stopPropagation() {
      // not needed by these tests
    },
  };
  return e as unknown as KeyboardEvent;
};

describe("typing keys in code mode", () => {
  const handler = createTypingKeyHandler({ mac: () => false, readOnly: () => false });
  it("Enter does not continue a list; format and label chords are swallowed and do nothing", () => {
    const code = fakeEditor(true);
    const enter = key({ key: "Enter" });
    handler(enter, code.ed);
    expect(enter.defaultPrevented).toBe(false);
    // The chords are consumed so the browser's own Ctrl+B / Ctrl+E (address bar) do not run instead.
    for (const init of [
      { key: "b", code: "KeyB", ctrlKey: true },
      { key: "e", code: "KeyE", ctrlKey: true },
      { key: "!", code: "Digit1", ctrlKey: true, shiftKey: true },
      { key: "Enter", code: "Enter", ctrlKey: true, shiftKey: true },
    ]) {
      const e = key(init);
      handler(e, code.ed);
      expect(e.defaultPrevented).toBe(true);
    }
    const plain = key({ key: "b", code: "KeyB" });
    handler(plain, code.ed);
    expect(plain.defaultPrevented).toBe(false);
    expect(code.applyEdit).not.toHaveBeenCalled();
  });
  it("label commands do nothing in a code note", async () => {
    const code = fakeEditor(true);
    await runLabelInsert(code.ed, 1);
    await runLabelToggle(code.ed);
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

describe("a code note has no labels, checkboxes or links", () => {
  const body = "# [중요] x\n- [ ] [[Reading list]] https://example.com\n";
  const code = fm("code: true\n") + body;
  const md = fm("") + body;
  it("markdownBodyOf is empty for a code note and the body otherwise", () => {
    expect(markdownBodyOf(code)).toBe("");
    expect(markdownBodyOf(fm('code: ""\n') + body)).toBe(body);
    expect(markdownBodyOf(md)).toBe(body);
  });
  it("indexing keeps the text searchable but finds no labels or links", () => {
    const entry = { titleKey: "t" } as NoteEntry;
    const c = indexText(entry, code);
    expect(c.entry.labelCandidates).toEqual([]);
    expect(c.links).toEqual([]);
    expect(c.entry.haystack).toContain("reading list");
    const m = indexText(entry, md);
    expect(m.entry.labelCandidates).toEqual(["중요"]);
    expect(m.links).toHaveLength(1);
  });
  it("the cross-note views see no labels or checkboxes in it", () => {
    expect(scanNote("a", code, ["중요"])).toEqual({
      labels: [],
      checks: [],
      dated: [],
      start: null,
      due: null,
    });
    const m = scanNote("a", md, ["중요"]);
    expect(m.labels).toHaveLength(1);
    expect(m.checks).toHaveLength(1);
  });
});
