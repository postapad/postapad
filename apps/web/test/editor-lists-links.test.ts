// Nested lists (Tab nests under CommonMark's content column, so every level renders), outside links in the live
// preview, the Insert link command and the list indent display option.
import { describe, expect, it } from "vitest";
import { normalizeSettings } from "@postapad/core";
import { computeLivePreview, type InlineSpec } from "../src/editor/live-preview";
import { applyFormat, continueList, linkEdit, type FormatEdit } from "../src/editor/formatting";
import { indentEdit, type IndentSize } from "../src/editor/indent";
import { computeFullPreview } from "../src/editor/full/full-model";

const apply = (text: string, e: FormatEdit) => text.slice(0, e.from) + e.insert + text.slice(e.to);

/** Type `keys` into an empty editor: text, "\n" = Enter (list continuation), "\t" = Tab. */
function typeKeys(keys: readonly string[], size: IndentSize): string {
  let text = "";
  let at = 0;
  for (const k of keys) {
    const sel = { from: at, to: at };
    const e =
      k === "\n" ? continueList(text, sel) : k === "\t" ? indentEdit(text, sel, size, false) : null;
    const edit = e ?? { from: at, to: at, insert: k, selFrom: at + k.length, selTo: at + k.length };
    text = apply(text, edit);
    at = edit.selFrom;
  }
  return text;
}

/** Lines with a rendered list marker: a bullet glyph, a checkbox or an ordered number. */
function markers(text: string): number {
  const lineOf = (pos: number) => text.slice(0, pos).split("\n").length;
  const lines = new Set<number>();
  for (const s of computeLivePreview(text, []))
    if (s.type === "bullet" || s.type === "task" || (s.type === "mark" && s.cls === "cm-md-olmark"))
      lines.add(lineOf(s.from));
  return lines.size;
}

const hidden = (text: string, specs: InlineSpec[]) =>
  specs.filter((s) => s.type === "hide").map((s) => text.slice(s.from, s.to));
const links = (text: string, specs: InlineSpec[]) =>
  specs
    .filter((s) => s.type === "mark" && s.cls === "cm-md-link")
    .map((s) => ("from" in s ? text.slice(s.from, s.to) : ""));

describe("nested lists: every level renders", () => {
  const firsts = ["- ", "* ", "1. ", "- [ ] ", "1. [ ] "];
  for (const size of [2, 4] as const)
    for (const first of firsts)
      it(`Tab x3 from "${first}" with ${String(size)}-space indent gives four rendered levels`, () => {
        const text = typeKeys(
          [`${first}하나`, "\n", "\t", "둘", "\n", "\t", "셋", "\n", "\t", "넷"],
          size,
        );
        expect(text.split("\n")).toHaveLength(4);
        expect(markers(text)).toBe(4);
      });

  it("a child of an ordered item is indented to its content column (3 spaces, not 2)", () => {
    expect(typeKeys(["1. a", "\n", "\t", "b"], 2)).toBe("1. a\n   2. b");
    expect(typeKeys(["10. a", "\n", "\t", "b"], 2)).toBe("10. a\n    11. b");
    // Bullet children of an ordered item: the third level used to read as plain text of the second.
    const mixed = "1. a\n   - b\n     - c";
    expect(markers(mixed)).toBe(3);
    // The old 2-space shape: CommonMark reads "1. c" as text of b, lenient nesting still draws it as an item.
    expect(markers("1. a\n  1. b\n    1. c")).toBe(3);
  });

  it("mixed ordered and unordered levels nest when typed", () => {
    // "- a", Enter, Tab, change the marker to "1." by hand, Enter, Tab.
    let text = typeKeys(["- a", "\n", "\t"], 2);
    text = text.replace(/- $/, "1. b");
    const at = text.length;
    const e1 = continueList(text, { from: at, to: at })!;
    text = apply(text, e1);
    const e2 = indentEdit(text, { from: e1.selFrom, to: e1.selFrom }, 2, false)!;
    text = apply(text, e2) + "c";
    expect(text).toBe("- a\n  1. b\n     2. c");
    expect(markers(text)).toBe(3);
  });

  it("tab-indented lists render at every level", () => {
    expect(markers("- a\n\t- b\n\t\t- c\n\t\t\t- d")).toBe(4);
    expect(markers("- [ ] a\n\t- [x] b\n\t\t- [ ] c")).toBe(3);
  });

  it("Shift+Tab goes back to the parent item's column", () => {
    const text = "1. a\n   - b\n     - c";
    const caret = text.length;
    const e = indentEdit(text, { from: caret, to: caret }, 2, true)!;
    expect(apply(text, e)).toBe("1. a\n   - b\n   - c");
    const e2 = indentEdit("1. a\n   - b", { from: 10, to: 10 }, 2, true)!;
    expect(apply("1. a\n   - b", e2)).toBe("1. a\n- b");
  });

  it("a selected block moves by the first item's step and keeps its shape", () => {
    const text = "1. a\n2. b\n   - c";
    const e = indentEdit(text, { from: 5, to: text.length }, 2, false)!;
    expect(apply(text, e)).toBe("1. a\n   2. b\n      - c");
  });

  it("a non-list line still gets plain spaces", () => {
    const e = indentEdit("본문", { from: 0, to: 0 }, 2, false)!;
    expect(e.insert).toBe("  ");
  });
});

describe("outside links in the live preview", () => {
  it("draws [text](url) as its text, markers hidden, unless a selection touches it", () => {
    const text = "보기 [사이트](https://example.com) 끝";
    const specs = computeLivePreview(text, []);
    expect(links(text, specs)).toEqual(["사이트"]);
    expect(hidden(text, specs)).toEqual(["[", "](https://example.com)"]);
    const raw = computeLivePreview(text, [{ from: 5, to: 5 }]);
    expect(links(text, raw)).toEqual([]);
    expect(hidden(text, raw)).toEqual([]);
  });
  it("draws <url> and bare addresses as links", () => {
    const text = "a <https://example.com/x> b https://example.org/y c";
    const specs = computeLivePreview(text, []);
    expect(links(text, specs)).toEqual(["https://example.com/x", "https://example.org/y"]);
    expect(hidden(text, specs)).toEqual(["<", ">"]);
  });
  it("leaves labels, images, empty link text and code alone", () => {
    for (const text of [
      "[메모] 글",
      "![그림](https://e.com/a.png)",
      "[](https://e.com)",
      "`https://e.com`",
    ])
      expect(links(text, computeLivePreview(text, []))).toEqual([]);
  });
  it("keeps emphasis inside link text", () => {
    const text = "[**굵게**](https://e.com)";
    const specs = computeLivePreview(text, []);
    expect(specs.some((s) => s.type === "mark" && s.cls === "cm-md-strong")).toBe(true);
    expect(links(text, specs)).toEqual(["**굵게**"]);
  });
});

describe("list indent option (display only)", () => {
  it("hides the leading whitespace and classes the line by level", () => {
    const text = "- a\n  - b\n    - c";
    const specs = computeLivePreview(text, [], undefined, [], undefined, { listIndent: true });
    expect(hidden(text, specs)).toEqual(["  ", "    "]);
    const lines = specs.filter((s) => s.type === "line").map((s) => s.cls);
    expect(lines).toEqual(["cm-md-li cm-md-li-1", "cm-md-li cm-md-li-2"]);
  });
  it("does nothing when off (the default look)", () => {
    const text = "- a\n  - b";
    expect(hidden(text, computeLivePreview(text, []))).toEqual([]);
  });
  it("is a normalized setting with 0 (as typed) as default", () => {
    expect(normalizeSettings({}).listIndent).toBe(0);
    expect(normalizeSettings({ listIndent: 1.5 }).listIndent).toBe(1.5);
    expect(normalizeSettings({ listIndent: 7 }).listIndent).toBe(0);
    expect(normalizeSettings({ listIndent: "2" }).listIndent).toBe(0);
  });
});

describe("Insert link", () => {
  const run = (text: string, from: number, to = from, url?: string) => {
    const e = linkEdit(text, { from, to }, url);
    return e && { text: apply(text, e), sel: [e.selFrom, e.selTo] };
  };
  it("wraps the selection with the caret in the destination", () => {
    expect(run("회의 메모", 3, 5)).toEqual({ text: "회의 [메모]()", sel: [8, 8] });
  });
  it("keeps surrounding spaces outside the brackets", () => {
    expect(run("a  b c", 1, 4)?.text).toBe("a  [b]() c");
  });
  it("turns a selected address into a link waiting for its text", () => {
    expect(run("go https://e.com now", 3, 16)).toEqual({
      text: "go [](https://e.com) now",
      sel: [4, 4],
    });
  });
  it("inserts an empty link at a caret", () => {
    expect(run("ab", 1)).toEqual({ text: "a[]()b", sel: [2, 2] });
  });
  it("unwraps the link at the caret (toggle)", () => {
    expect(run("x [사이트](https://e.com) y", 5)).toEqual({ text: "x 사이트 y", sel: [2, 5] });
  });
  it("pasting an address over a selection makes a link; nothing without a selection or a valid address", () => {
    expect(run("노트 보기", 3, 5, "https://e.com")).toEqual({
      text: "노트 [보기](https://e.com)",
      sel: [22, 22],
    });
    expect(run("노트", 1, 1, "https://e.com")).toBeNull();
    expect(run("노트", 0, 2, "javascript:alert(1)")).toBeNull();
  });
  it("runs as the link format kind and never touches fenced code", () => {
    expect(applyFormat("a b", { from: 2, to: 3 }, "link")?.insert).toBe("[b]()");
    expect(applyFormat("```\nx\n```", { from: 4, to: 5 }, "link")).toBeNull();
  });
});

describe("lenient nesting (display only, the text is never changed)", () => {
  const drawn = (
    text: string,
    specs: readonly (InlineSpec | ReturnType<typeof computeFullPreview>[number])[],
  ) =>
    specs
      .filter(
        (s) =>
          s.type === "bullet" ||
          s.type === "task" ||
          (s.type === "mark" && s.cls === "cm-md-olmark"),
      )
      .map((s) => ("from" in s ? text.slice(s.from, s.to) : ""));
  const levels = (text: string) =>
    computeLivePreview(text, [], undefined, [], undefined, { listIndent: true })
      .filter((s) => s.type === "line" && s.cls.startsWith("cm-md-li"))
      .map((s) => (s.type === "line" ? s.cls.slice(-1) : ""));
  const cases: [string, string, string[], string[]][] = [
    [
      "2 spaces under 1.",
      "1. a\n  1. b\n    1. c\n      1. d",
      ["1.", "1.", "1.", "1."],
      ["1", "2", "3"],
    ],
    ["3 spaces under 10.", "10. a\n   1. b\n     1. c", ["10.", "1.", "1."], ["1", "2"]],
    ["tabs", "1. a\n\t1. b\n\t\t1. c", ["1.", "1.", "1."], ["1", "2"]],
    ["mixed", "- a\n  1. b\n    - c\n      1. d", ["-", "1.", "-", "1."], ["1", "2", "3"]],
    [
      "checklists",
      "1. [ ] a\n  - [x] b\n    - [ ] c",
      ["1.", "[ ] ", "- [x] ", "- [ ] "],
      ["1", "2"],
    ],
  ];
  for (const [name, text, marks, lv] of cases)
    it(`draws every level: ${name}`, () => {
      expect(drawn(text, computeLivePreview(text, []))).toEqual(marks);
      expect(levels(text)).toEqual(lv);
      // WYSIWYG mode draws the same markers.
      expect(drawn(text, computeFullPreview(text))).toEqual(marks);
    });
  it("keeps a lazy line raw while the caret is on its marker, and ignores text and other lines", () => {
    const text = "1. a\n  1. b\n    1. c";
    expect(drawn(text, computeLivePreview(text, [{ from: 16, to: 16 }]))).toEqual(["1.", "1."]);
    // Not indented past the item's marker: stays text. Outside a list: stays text.
    expect(drawn("- a\nb - c", computeLivePreview("- a\nb - c", []))).toEqual(["-"]);
    expect(drawn("text\n    - x", computeLivePreview("text\n    - x", []))).toEqual([]);
  });
});

describe("WYSIWYG mode links", () => {
  it("draws bare addresses as links", () => {
    const text = "see https://example.com/x now";
    const specs = computeFullPreview(text);
    expect(links(text, specs as InlineSpec[])).toEqual(["https://example.com/x"]);
  });
});
