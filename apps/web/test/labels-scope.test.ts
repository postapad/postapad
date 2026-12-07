import { describe, expect, it } from "vitest";
import { definedLabelsOf, definedNamesFor } from "../src/labels/defined";
import { bracketAtCaret, topBracketWords } from "../src/labels/promote";
import { escapePositions } from "../src/labels/paste-extension";
import { labelNamesInText, localLabelsOfText } from "../src/labels/local";

describe("definedLabelsOf", () => {
  const e = (c: string[] | null) => ({ labelCandidates: c });
  it("keeps only defined names, in note order, and null while unindexed", () => {
    const names = definedNamesFor(e([]), ["중요", "todo"]);
    expect(definedLabelsOf(e(["foo", "중요", "bar"]), names)).toEqual(["중요"]);
    expect(definedLabelsOf(e(["foo"]), names)).toEqual([]);
    expect(definedLabelsOf(e(null), names)).toBeNull();
    expect(definedLabelsOf(e(["중요"]), [])).toEqual([]);
  });
  it("compares names after NFC", () => {
    expect(definedLabelsOf(e(["á"]), ["á"])).toEqual(["á"]);
  });
});

describe("bracketAtCaret", () => {
  const view = "# T\n\nsee [foo] and [중요] and `[code]`\n";
  const at = (i: number) => ({ from: i, to: i });
  it("finds undefined bracket text under the caret", () => {
    const i = view.indexOf("[foo]");
    expect(bracketAtCaret(view, at(i + 2), ["중요"])).toEqual({
      name: "foo",
      from: i,
      to: i + 5,
    });
  });
  it("ignores defined labels, code spans and plain text", () => {
    expect(bracketAtCaret(view, at(view.indexOf("[중요]") + 1), ["중요"])).toBeNull();
    expect(bracketAtCaret(view, at(view.indexOf("[code]") + 1), [])).toBeNull();
    expect(bracketAtCaret(view, at(2), [])).toBeNull();
  });
});

describe("topBracketWords", () => {
  it("lists undefined names used in two or more notes, most used first, max 20", () => {
    const es = [
      { labelCandidates: ["a", "b", "중요"] },
      { labelCandidates: ["a", "b"] },
      { labelCandidates: ["a"] },
      { labelCandidates: ["중요"] },
      { labelCandidates: null },
      { labelCandidates: ["b"], trashedAt: 5 },
    ];
    expect(topBracketWords(es, ["중요"])).toEqual([
      { name: "a", notes: 3 },
      { name: "b", notes: 2 },
    ]);
    const many = Array.from({ length: 30 }, (_, i) => `w${i}`);
    expect(
      topBracketWords([{ labelCandidates: many }, { labelCandidates: many }], []),
    ).toHaveLength(20);
  });
});

describe("paste escape positions", () => {
  it("escapes only defined labels, once each, resolved ones after the ~~", () => {
    const text = "[a] [b] ~~[a]~~ `[a]` [c](u)";
    const out = escapePositions(text, ["a"]);
    expect(out).toEqual([0, 10]);
    let s = text;
    for (const p of [...out].reverse()) s = s.slice(0, p) + "\\" + s.slice(p);
    expect(s).toBe("\\[a] [b] ~~\\[a]~~ `[a]` [c](u)");
  });
  it("handles Korean labels", () => {
    expect(escapePositions("끝 [중요]", ["중요"])).toEqual([2]);
  });
});

describe("note-local labels", () => {
  it("joins a note's local labels to the global names for that note only", () => {
    const local = { labelCandidates: ["draft", "중요"], localLabels: ["draft", "중요"] };
    expect(definedNamesFor(local, ["중요"])).toEqual(["중요", "draft"]);
    expect(definedLabelsOf(local, definedNamesFor(local, ["중요"]))).toEqual(["draft", "중요"]);
    // Lists of the vault's labels pass the global names only: the local label does not show there.
    expect(definedLabelsOf(local, ["중요"])).toEqual(["중요"]);
    expect(definedNamesFor({ labelCandidates: [] }, ["a"])).toEqual(["a"]);
  });

  it("reads the local labels of an editor text", () => {
    const text = '---\nlabels: [draft, " x"]\n---\n[draft] and [foo]\n';
    expect(localLabelsOfText(text)).toEqual(["draft"]);
    expect(localLabelsOfText("﻿" + text)).toEqual(["draft"]);
    expect(localLabelsOfText("[draft]\n")).toEqual([]);
    expect(labelNamesInText(text, ["중요"])).toEqual(["중요", "draft"]);
  });

  it("does not offer Make label for a local label, only for other bracket text", () => {
    const text = "---\nlabels: [draft]\n---\n[draft] and [foo]\n";
    const names = labelNamesInText(text, []);
    const at = (s: string) => ({ from: text.indexOf(s) + 2, to: text.indexOf(s) + 2 });
    expect(bracketAtCaret(text, at("[draft]"), names)).toBeNull();
    expect(bracketAtCaret(text, at("[foo]"), names)?.name).toBe("foo");
  });
});
