// Syntax highlighting of code blocks and code notes: language names, block discovery (also in quotes and lists),
// range mapping across quote markers, and the decoration set (text is never part of it).
import { describe, expect, it } from "vitest";
import { EditorState } from "@codemirror/state";
import {
  codeNoteExtension,
  codeBlocks,
  buildCodeMarks,
} from "../src/editor/code-highlight-extension";
import { markdownLanguage } from "../src/editor/cm-extensions";
import { CODE_LANGUAGES, fenceLanguageWord, findCodeLanguage } from "../src/editor/code-languages";
import { loadParser } from "../src/editor/code-highlight-loaders";
import { highlightCode, mapRanges, MAX_HIGHLIGHT_CHARS } from "../src/editor/code-highlight";

const state = (doc: string, code?: { code: boolean; language: string | null }) =>
  EditorState.create({
    doc,
    extensions: [markdownLanguage, ...(code ? [codeNoteExtension(code)] : [])],
  });
const classesAt = (st: EditorState, bodyStart = 0) => {
  const { marks } = buildCodeMarks(st, bodyStart);
  const out: string[] = [];
  marks.between(0, st.doc.length, (from, to, d) => {
    out.push(`${st.sliceDoc(from, to)}:${(d.spec as { class: string }).class}`);
  });
  return out;
};

describe("language names", () => {
  it("resolves ids and aliases case-insensitively", () => {
    expect(findCodeLanguage("JS")?.id).toBe("javascript");
    expect(findCodeLanguage("py")?.id).toBe("python");
    expect(findCodeLanguage("c++")?.id).toBe("cpp");
    expect(findCodeLanguage("bash")?.id).toBe("shell");
    expect(findCodeLanguage("klingon")).toBeNull();
    expect(findCodeLanguage("")).toBeNull();
    expect(CODE_LANGUAGES.length).toBe(14);
  });
  it("reads the language word of an info string", () => {
    expect(fenceLanguageWord("js")).toBe("js");
    expect(fenceLanguageWord("Python title=x")).toBe("python");
    expect(fenceLanguageWord("{.python .numberLines}")).toBe("python");
    expect(fenceLanguageWord("")).toBe("");
  });
});

describe("highlightCode", () => {
  it("every listed language loads and colours something", async () => {
    const samples: Record<string, string> = {
      javascript: "const a = 'x'; // c\nfunction f() { return 1 }",
      typescript: "interface A { x: number }\nconst a: A = { x: 1 }",
      python: "def f(x):\n    return 'a' + str(1)  # c",
      json: '{"a": [1, true, null, "s"]}',
      css: "a { color: red; } /* c */",
      html: '<div class="a">hi</div>',
      markdown: "# Title\n\n*em* and `code`",
      rust: 'fn main() { let x = "a"; } // c',
      shell: 'echo "a" # c\nif [ -f x ]; then ls; fi',
      sql: "SELECT a FROM t WHERE b = 'x'; -- c",
      yaml: "a: 1\nb: [x, 'y']\n# c",
      java: 'public class A { int x = 1; String s = "a"; }',
      c: "#include <stdio.h>\nint main() { return 0; }",
      cpp: "#include <vector>\nstd::vector<int> v; // c",
    };
    for (const l of CODE_LANGUAGES) {
      const parser = await loadParser(l.id);
      expect(parser, l.id).not.toBeNull();
      expect(highlightCode(parser!, l.id, samples[l.id]!).length, l.id).toBeGreaterThan(0);
    }
  });
  it("classifies JavaScript tokens", async () => {
    const parser = (await loadParser("javascript"))!;
    const code = "const a = 'x'; // c";
    const got = highlightCode(parser, "javascript", code).map(
      (r) => `${code.slice(r.from, r.to)}:${r.cls}`,
    );
    expect(got).toContain("const:hl-keyword");
    expect(got).toContain("'x':hl-string");
    expect(got).toContain("// c:hl-comment");
  });
  it("shows very long code plain", async () => {
    const parser = (await loadParser("json"))!;
    expect(highlightCode(parser, "json", "1".repeat(MAX_HIGHLIGHT_CHARS + 1))).toEqual([]);
  });
});

describe("mapRanges", () => {
  it("maps joined-text ranges back across segments and splits at borders", () => {
    // segments [10,13) and [20,23): joined "abc\ndef"
    const segs = [
      { from: 10, to: 13 },
      { from: 20, to: 23 },
    ];
    expect(mapRanges(segs, [{ from: 1, to: 6, cls: "x" }])).toEqual([
      { from: 11, to: 13, cls: "x" },
      { from: 20, to: 22, cls: "x" },
    ]);
  });
});

describe("code blocks in a document", () => {
  it("finds fences with a known language, also in quotes and lists", () => {
    const doc =
      "```js\nlet a\n```\n\n> ```py\n> x = 1\n> ```\n\n- item\n\n  ```rust\n  let b\n  ```\n\n```nope\nz\n```\n\n```\nplain\n```\n";
    const blocks = codeBlocks(state(doc), 0);
    expect(blocks.map((b) => b.lang)).toEqual(["javascript", "python", "rust"]);
    const py = blocks[1]!;
    expect(py.segments.map((s) => doc.slice(s.from, s.to))).toEqual(["x = 1"]);
  });
  it("decorates a quoted fence without touching the quote marker or the text", async () => {
    await loadParser("python");
    const doc = "> ```python\n> def f(): return 1\n> ```\n";
    const st = state(doc);
    const got = classesAt(st);
    expect(got).toContain("def:hl-keyword");
    expect(got.every((g) => !g.includes(">"))).toBe(true);
    expect(st.doc.toString()).toBe(doc);
  });
  it("highlights a whole code note after the frontmatter", async () => {
    await loadParser("javascript");
    const fm = "---\nid: X\ncode: javascript\n---\n";
    const doc = fm + "const a = 1";
    const st = state(doc, { code: true, language: "javascript" });
    const got = classesAt(st, fm.length);
    expect(got).toContain("const:hl-keyword");
    expect(got.some((g) => g.startsWith("code"))).toBe(false); // frontmatter is not code
  });
  it("code note without a language, or an unknown one, has no marks; fences are not read in a code note", async () => {
    const doc = "```js\nconst a\n```";
    expect(classesAt(state(doc, { code: true, language: null }))).toEqual([]);
    expect(classesAt(state(doc, { code: true, language: "klingon" }))).toEqual([]);
  });
});
