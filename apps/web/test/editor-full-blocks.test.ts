// Full mode block polish: per-level quote bars, collapsed setext underline and fence lines, the rule widget, image
// placeholder, blank-line styling, and the link under a click. Model-level (no DOM) plus the same EditorState the
// editor builds, so the line-ending model (doc-text.ts) is in play.
import { describe, expect, it } from "vitest";
import { EditorState } from "@codemirror/state";
import { ensureSyntaxTree } from "@codemirror/language";
import { markdownParser } from "../src/editor/markdown";
import { documentFor, viewText } from "../src/editor/doc-text";
import { computeFullPreview, atomicRanges } from "../src/editor/full/full-model";
import { linkAt } from "../src/editor/full/full-links";
import { fullModeExtensions, fullModeField } from "../src/editor/full/full-extension";
import { markdownLanguage } from "../src/editor/cm-extensions";

const lines = (text: string, cls: RegExp) =>
  computeFullPreview(text).flatMap((s) => (s.type === "line" && cls.test(s.cls) ? [s] : []));
const hides = (text: string) =>
  computeFullPreview(text).flatMap((s) => (s.type === "hide" ? [text.slice(s.from, s.to)] : []));

describe("quote bars", () => {
  it("gives every line the depth of its innermost quote", () => {
    const text = "> a\n> > b\n> > > c\n>\n> d\n\n> > > > > e\n";
    const q = lines(text, /^cm-full-q/).map((s) => [
      text.slice(s.at, text.indexOf("\n", s.at)),
      s.cls,
    ]);
    expect(q).toEqual([
      ["> a", "cm-full-q1"],
      ["> > b", "cm-full-q2"],
      ["> > > c", "cm-full-q3"],
      [">", "cm-full-q1"],
      ["> d", "cm-full-q1"],
      ["> > > > > e", "cm-full-q4"],
    ]);
  });
});

describe("collapsed lines", () => {
  it("hides the whole setext underline line, with its line break", () => {
    const text = "Title\n=====\nnext\n";
    expect(hides(text)).toContain("\n=====");
    expect(lines(text, /cm-md-setext/)).toHaveLength(0);
    expect(lines(text, /cm-md-h1/)).toHaveLength(1);
  });

  it("hides fence lines around code and keeps the code lines", () => {
    const text = "a\n```\ncode 1\n\ncode 2\n```\nb\n";
    expect(hides(text)).toContain("```\n");
    expect(hides(text)).toContain("\n```");
    const code = lines(text, /^cm-md-codeblock$/);
    expect(code).toHaveLength(3); // the three code lines (the first also rides on the merged fence line)
    // The merged first line (fence + first code line) starts the block; the last code line ends it.
    expect(lines(text, /codeblock-first/).map((s) => text.slice(s.at, s.at + 8))).toEqual([
      "```\ncode",
    ]);
    expect(lines(text, /codeblock-last/).map((s) => text.slice(s.at, s.at + 6))).toEqual([
      "code 2",
    ]);
    // A blank line inside code is not a paragraph gap.
    expect(lines(text, /cm-full-blank/)).toHaveLength(1); // only the final empty line
  });

  it("keeps the fences of an empty block and the info string of an opening fence", () => {
    expect(hides("```\n```\n")).not.toContain("```\n");
    const text = "```ts\nx\n```\n";
    expect(hides(text)).not.toContain("```ts\n");
  });
});

describe("rule, image, blank lines", () => {
  it("replaces a thematic break line by a rule widget, atomically", () => {
    const text = "a\n\n---\n\nb\n";
    const specs = computeFullPreview(text);
    expect(specs).toContainEqual({ type: "rule", from: 3, to: 6 });
    expect(specs.some((s) => s.type === "line" && s.cls === "cm-md-hr")).toBe(false);
    expect(atomicRanges(specs)).toContainEqual({ from: 3, to: 6 });
  });

  it("keeps the plain rendering of a rule inside a quote", () => {
    const specs = computeFullPreview("> ---\n");
    expect(specs.some((s) => s.type === "rule")).toBe(false);
  });

  it("shows alt text for an image and a placeholder when there is none", () => {
    const text = "![a cat](https://e.invalid/c.png) and ![](https://e.invalid/d.png)";
    const specs = computeFullPreview(text);
    const alt = specs.filter((s) => s.type === "mark" && s.cls === "cm-full-image");
    expect(alt.map((s) => (s.type === "mark" ? text.slice(s.from, s.to) : ""))).toEqual(["a cat"]);
    expect(specs.filter((s) => s.type === "image")).toHaveLength(1);
    expect(hides(text)).toContain("](https://e.invalid/c.png)");
  });

  it("marks empty lines outside code and tables", () => {
    const text = "a\n\nb\n\n| x |\n| - |\n| 1 |\n\n    code\n\n    more\n";
    const at = lines(text, /cm-full-blank/).map((s) => s.at);
    expect(at).toEqual([2, 5, text.indexOf("\n\n    code") + 1, text.length]);
  });
});

describe("through the editor state", () => {
  it("builds on CRLF and mixed endings with the same offsets as the line view", () => {
    const text = "# T\r\n\r\n> > q\r\n---\r\nTitle\n=====\r\n```\r\ncode\r\n```\r\n";
    const { doc, extension } = documentFor(text);
    const field = fullModeField({ composing: false });
    const state = EditorState.create({
      doc,
      extensions: [extension, markdownLanguage, fullModeExtensions(field)],
    });
    expect(viewText(state)).toBe(text.replace(/\r\n/g, "\n"));
    expect(atomicRanges(computeFullPreview(viewText(state))).length).toBeGreaterThan(0);
    expect(state.field(field).atomic.size).toBeGreaterThan(0);
  });
});

describe("linkAt", () => {
  const at = (text: string, needle: string, edge = false) => {
    const state = EditorState.create({
      doc: text,
      extensions: [markdownLanguage],
    });
    ensureSyntaxTree(state, state.doc.length, 1000);
    return linkAt(state, text.indexOf(needle) + 1, edge);
  };
  it("finds outside links, note links and ignores code and bare text", () => {
    expect(at("see [site](https://e.invalid/x) now", "site")).toEqual({
      kind: "url",
      url: "https://e.invalid/x",
    });
    expect(at("<https://e.invalid/y>", "e.invalid")).toEqual({
      kind: "url",
      url: "https://e.invalid/y",
    });
    expect(at("[[01HZZZZZZZZZZZZZZZZZZZZZZZ|other]]", "other")).toMatchObject({ kind: "note" });
    expect(at("[[My note]]", "My")).toEqual({
      kind: "note",
      target: { kind: "title", title: "My note" },
    });
    expect(at("`[[My note]]`", "My")).toBeNull();
    expect(at("```\n[x](https://e.invalid)\n```", "x]")).toBeNull();
    expect(at("[x](javascript:alert(1))", "x")).toBeNull();
    expect(at("plain text", "plain")).toBeNull();
    expect(at("![alt](https://e.invalid/i.png)", "alt")).toBeNull();
  });
});

describe("size", () => {
  it("renders a 1 MB note quickly", () => {
    const para =
      "# Head\n\n> quote\n> > deep\n\n---\n\nText with [link](https://e.invalid) and **bold**.\n\n```\ncode\n```\n\n";
    const text = para.repeat(Math.ceil(1_000_000 / para.length));
    const t0 = performance.now();
    const tree = markdownParser.parse(text);
    const parse = performance.now() - t0;
    const t1 = performance.now();
    const specs = computeFullPreview(text, tree);
    const model = performance.now() - t1;
    expect(specs.length).toBeGreaterThan(1000);
    expect(model).toBeLessThan(Math.max(1500, parse * 4));
  });
});

describe("code inside quotes", () => {
  /** What stays visible once every hidden range is removed. */
  const visible = (text: string) => {
    const cut = new Array<boolean>(text.length).fill(false);
    for (const s of computeFullPreview(text))
      if (s.type === "hide") for (let i = s.from; i < s.to; i++) cut[i] = true;
    return Array.from(text)
      .filter((_, i) => !cut[i])
      .join("");
  };

  it("hides the quote markers and the fences of a quoted code block", () => {
    expect(visible("> a\n> ```\n> let x;\n>\n> y\n> ```\n> end\n")).toBe("a\nlet x;\n\ny\nend\n");
    expect(visible("> > ```\n> > x\n> > ```\n")).toBe("x\n");
  });

  it("keeps the code panel and the quote bar on the same lines", () => {
    const text = "> a\n> ```\n> code 1\n> code 2\n> ```\n> b\n";
    expect(lines(text, /codeblock-first/)).toHaveLength(1);
    expect(lines(text, /codeblock-last/).map((s) => text.slice(s.at, s.at + 8))).toEqual([
      "> code 2",
    ]);
    expect(lines(text, /^cm-full-q1$/)).toHaveLength(6);
  });

  it("does not collapse the fence lines of an empty quoted block", () => {
    expect(hides("> ```\n> ```\n")).not.toContain("> ```\n");
  });
});
