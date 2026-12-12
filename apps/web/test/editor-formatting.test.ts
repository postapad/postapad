// Pure formatting commands. Selection is marked in the strings: [selected] or a | caret.
import { describe, expect, it } from "vitest";
import {
  activeFormats,
  applyFormat,
  continueList,
  headingLevelEdit,
  inlineSpans,
  type FormatEdit,
  type FormatKind,
} from "../src/editor/formatting";
import { indentEdit } from "../src/editor/indent";

function parse(marked: string): { text: string; from: number; to: number } {
  const caret = marked.indexOf("|");
  if (caret >= 0)
    return { text: marked.slice(0, caret) + marked.slice(caret + 1), from: caret, to: caret };
  const from = marked.indexOf("[[");
  const to = marked.indexOf("]]") - 2;
  return { text: marked.replace("[[", "").replace("]]", ""), from, to };
}

function show(text: string, e: FormatEdit | null, fallback: string): string {
  if (!e) return fallback;
  const out = text.slice(0, e.from) + e.insert + text.slice(e.to);
  return e.selFrom === e.selTo
    ? out.slice(0, e.selFrom) + "|" + out.slice(e.selFrom)
    : out.slice(0, e.selFrom) + "[[" + out.slice(e.selFrom, e.selTo) + "]]" + out.slice(e.selTo);
}

const run = (marked: string, kind: FormatKind) => {
  const { text, from, to } = parse(marked);
  return show(text, applyFormat(text, { from, to }, kind), marked);
};
const enter = (marked: string) => {
  const { text, from, to } = parse(marked);
  return show(text, continueList(text, { from, to }), marked);
};

describe("inline toggles", () => {
  it("wraps and unwraps a selection", () => {
    expect(run("say [[hello]] there", "bold")).toBe("say **[[hello]]** there");
    expect(run("say **[[hello]]** there", "bold")).toBe("say [[hello]] there");
    expect(run("say [[hello]] there", "strike")).toBe("say ~~[[hello]]~~ there");
    expect(run("say ~~[[hello]]~~ there", "strike")).toBe("say [[hello]] there");
    expect(run("say [[hello]] there", "italic")).toBe("say *[[hello]]* there");
    expect(run("say *[[hello]]* there", "italic")).toBe("say [[hello]] there");
  });
  it("wraps the word under the caret, or inserts an empty pair", () => {
    expect(run("say he|llo there", "italic")).toBe("say *he|llo* there");
    expect(run("say | there", "bold")).toBe("say **|** there");
    expect(run("say **he|llo** there", "bold")).toBe("say he|llo there");
  });
  it("keeps surrounding whitespace outside the delimiters", () => {
    expect(run("say[[ hello ]]there", "bold")).toBe("say **[[hello]]** there");
  });
  it("Korean text: whole word, selection, unwrap", () => {
    expect(run("오늘 회|의 메모", "bold")).toBe("오늘 **회|의** 메모");
    expect(run("오늘 [[회의]] 메모", "strike")).toBe("오늘 ~~[[회의]]~~ 메모");
    expect(run("오늘 **[[회의]]** 메모", "bold")).toBe("오늘 [[회의]] 메모");
    expect(run("가*나|다*", "italic")).toBe("가나|다");
  });
  it("code spans pick a longer backtick run", () => {
    expect(run("a [[x`y]] b", "code")).toBe("a `` [[x`y]] `` b");
    expect(run("a `[[code]]` b", "code")).toBe("a [[code]] b");
  });
  it("multi-line: wraps each non-blank line, unwraps when all have it", () => {
    expect(run("[[one\n\ntwo]]", "bold")).toBe("**[[one**\n\n**two]]**");
    expect(run("**[[one**\n\n**two]]**", "bold")).toBe("[[one\n\ntwo]]");
  });
  it("never touches fenced code", () => {
    expect(run("```\n[[code]]\n```", "bold")).toBe("```\n[[code]]\n```");
    expect(run("~~~js\nx|y\n~~~", "italic")).toBe("~~~js\nx|y\n~~~");
  });
  it("leaves unrelated bytes alone (minimal edit)", () => {
    const text = "a\tb  **c** d";
    const e = applyFormat(text, { from: 8, to: 8 }, "bold");
    expect(e).not.toBeNull();
    expect(e!.insert).toBe("c");
    expect(text.slice(0, e!.from) + e!.insert + text.slice(e!.to)).toBe("a\tb  c d");
  });
});

describe("line toggles", () => {
  it("prefixes every selected line and removes when all have it", () => {
    expect(run("[[a\nb]]", "bullet")).toBe("- [[a\n- b]]");
    expect(run("- [[a\n- b]]", "bullet")).toBe("[[a\nb]]");
    expect(run("[[a\nb]]", "numbered")).toBe("1. [[a\n2. b]]");
    expect(run("[[a\nb]]", "task")).toBe("- [ ] [[a\n- [ ] b]]");
    expect(run("[[a\nb]]", "quote")).toBe("> [[a\n> b]]");
    expect(run("ti|tle", "heading")).toBe("## ti|tle");
    expect(run("## ti|tle", "heading")).toBe("ti|tle");
  });
  it("switches one list kind to another", () => {
    expect(run("- it|em", "task")).toBe("- [ ] it|em");
    expect(run("1. it|em", "bullet")).toBe("- it|em");
  });
  it("Korean list items", () => {
    expect(run("[[우유\n계란]]", "task")).toBe("- [ ] [[우유\n- [ ] 계란]]");
  });
  it("a selection ending at a line start excludes that line", () => {
    expect(run("[[a\n]]b", "bullet")).toBe("- [[a\n]]b");
  });
  it("check flips boxes and keeps the selection", () => {
    expect(run("- [ ] 우|유", "check")).toBe("- [x] 우|유");
    expect(run("- [x] 우|유", "check")).toBe("- [ ] 우|유");
    expect(run("[[- [x] a\n- [ ] b]]", "check")).toBe("[[- [x] a\n- [x] b]]");
    expect(run("plain|", "check")).toBe("plain|");
  });
});

describe("check with resolve stamps", () => {
  const at = "2026-12-05T14:02:11+09:00";
  const run = (marked: string, stamp: { at: string | null; doneAt?: string }) => {
    const sel = marked.indexOf("|");
    const text = marked.replace("|", "");
    const e = applyFormat(text, { from: sel, to: sel }, "check", { ...stamp, labelNames: [] })!;
    return text.slice(0, e.from) + e.insert + text.slice(e.to);
  };
  it("writes the time at the end of the line and removes it again", () => {
    const checked = run("- [ ] 우|유", { at });
    expect(checked).toBe(`- [x] 우유 ✅ ${at}`);
    expect(run(checked.replace("우유", "우|유"), { at: null })).toBe("- [ ] 우유");
  });
  it("writes only the state when stamps are off", () => {
    expect(run("- [ ] 우|유", { at: null })).toBe("- [x] 우유");
  });
  it("counts a `when done` repeat from the done time when stamps are off", () => {
    const done = { at: null, doneAt: "2026-12-08T10:00:00+09:00" };
    expect(run("- [ ] 물|주기 🔁 every week when done 📅 2026-11-01", done)).toBe(
      "- [ ] 물주기 🔁 every week when done 📅 2026-12-15\n- [x] 물주기 🔁 every week when done 📅 2026-11-01",
    );
  });
  it("stamps every box of a selection and keeps the selection on the same text", () => {
    const text = "- [ ] a\n- [ ] b";
    const e = applyFormat(text, { from: 2, to: text.length }, "check", { at, labelNames: [] })!;
    const out = text.slice(0, e.from) + e.insert + text.slice(e.to);
    expect(out).toBe(`- [x] a ✅ ${at}\n- [x] b ✅ ${at}`);
    expect(out.slice(e.selFrom, e.selTo)).toContain("b");
  });
});

describe("continueList", () => {
  it("continues bullets, tasks (unchecked) and numbers", () => {
    expect(enter("- a|")).toBe("- a\n- |");
    expect(enter("* a|")).toBe("* a\n* |");
    expect(enter("- [x] 완료|")).toBe("- [x] 완료\n- [ ] |");
    expect(enter("  1) a|")).toBe("  1) a\n  2) |");
  });
  it("splits the item at the caret", () => {
    expect(enter("- ab|cd")).toBe("- ab\n- |cd");
  });
  it("renumbers following siblings", () => {
    expect(enter("1. a|\n2. b\n3. c")).toBe("1. a\n2. |\n3. b\n4. c");
  });
  it("ends the list on an empty item", () => {
    expect(enter("- a\n- |")).toBe("- a\n|");
  });
  it("continues quotes, not table rows", () => {
    expect(enter("> 인용|")).toBe("> 인용\n> |");
    expect(enter("| a | b |")).toBe("| a | b |");
  });
  it("plain newline elsewhere", () => {
    expect(continueList("plain", { from: 5, to: 5 })).toBeNull();
    expect(continueList("- a", { from: 1, to: 1 })).toBeNull(); // caret inside the marker
    expect(continueList("```\n- a\n```", { from: 7, to: 7 })).toBeNull(); // fenced code
  });
});

describe("continueList closes a code fence (E-5)", () => {
  it("Enter at the end of an unclosed opening fence adds the closing fence", () => {
    expect(enter("```|")).toBe("```\n|\n```");
    expect(enter("앞\n```js|")).toBe("앞\n```js\n|\n```");
    expect(enter("~~~~ 파이썬|")).toBe("~~~~ 파이썬\n|\n~~~~");
    expect(enter("  ```|\n뒤 문단")).toBe("  ```\n|\n  ```\n뒤 문단"); // runs to the end: unclosed
  });
  it("keeps quote markers and indentation", () => {
    expect(enter("> ```|")).toBe("> ```\n> |\n> ```");
    expect(enter("> > ```py|")).toBe("> > ```py\n> > |\n> > ```");
    expect(enter(">```|")).toBe(">```\n> |\n>```");
  });
  it("only a line break when the fence is closed or the caret is not at its end", () => {
    expect(enter("```|\ncode\n```")).toBe("```|\ncode\n```"); // already closed: CodeMirror's newline
    expect(enter("``|`")).toBe("``|`");
    expect(enter("```a`|")).toBe("```a`|"); // a backtick in the info string: not a fence
    expect(enter("```\ncode\n```|")).toBe("```\ncode\n```|"); // a closing fence
    expect(enter("```\n```|")).toBe("```\n```|"); // closes the block above
    expect(enter("    ```|")).toBe("    ```|"); // indented code, not a fence
  });
});

describe("activeFormats", () => {
  it("reports inline and line formats at the caret", () => {
    const f = activeFormats("- **굵게** text", { from: 5, to: 5 });
    expect([...f].sort()).toEqual(["bold", "bullet"]);
    expect(activeFormats("**b**", { from: 0, to: 0 }).has("bold")).toBe(false);
  });
  it("finds spans", () => {
    expect(inlineSpans("a `x` **y** ~~z~~ *w*").map((s) => s.kind)).toEqual([
      "code",
      "bold",
      "strike",
      "italic",
    ]);
  });
});

describe("indentEdit", () => {
  const tab = (marked: string, outdent = false) => {
    const { text, from, to } = parse(marked);
    return show(text, indentEdit(text, { from, to }, 2, outdent), marked);
  };
  it("indents and outdents list items", () => {
    expect(tab("- a|")).toBe("  - a|");
    expect(tab("  - a|", true)).toBe("- a|");
    expect(tab("\t- a|", true)).toBe("- a|");
  });
  it("inserts spaces on a plain line", () => {
    expect(tab("ab|c")).toBe("ab  |c");
  });
  it("indents every selected line", () => {
    // a selection starting at a line start keeps covering the new indent
    expect(tab("[[a\nb]]")).toBe("[[  a\n  b]]");
  });
  it("nothing to outdent", () => {
    expect(tab("a|", true)).toBe("a|");
  });
});

describe("formatting inside quotes", () => {
  it("wraps text after the quote marker, not the marker", () => {
    expect(run("> [[hello]]", "code")).toBe("> `[[hello]]`");
    expect(run("[[> hello]]", "code")).toBe("> `[[hello]]`");
    expect(run("> > he|llo", "code")).toBe("> > `he|llo`");
    expect(run("> `[[hello]]`", "code")).toBe("> [[hello]]");
  });

  it("keeps the marker on every selected line", () => {
    expect(run("[[> one\n> two]]", "code")).toBe("> `[[one`\n> `two]]`");
    expect(run("[[> `one`\n> `two`]]", "code")).toBe("> [[one\n> two]]");
    expect(run("[[> one\n>\n> two]]", "code")).toBe("> `[[one`\n>\n> `two]]`");
  });

  it("never touches a fenced code block inside a quote", () => {
    expect(run("> ```\n> co|de\n> ```", "code")).toBe("> ```\n> co|de\n> ```");
    expect(run("> ```\n> [[a\n> b]]\n> ```", "bold")).toBe("> ```\n> [[a\n> b]]\n> ```");
    // The fence ends with the quote.
    expect(run("> ```\n> x\n\nsa|y", "code")).toBe("> ```\n> x\n\n`sa|y`");
  });

  it("reports the code format inside a quote", () => {
    const { text, from, to } = parse("> a `co|de` b");
    expect(activeFormats(text, { from, to }).has("code")).toBe(true);
    expect(activeFormats(text, { from, to }).has("quote")).toBe(true);
  });
});

describe("heading level with Tab / Shift+Tab", () => {
  const lvl = (marked: string, outdent: boolean): string => {
    const { text, from, to } = parse(marked);
    const r = headingLevelEdit(text, { from, to }, outdent);
    return r === null ? "<none>" : show(text, r.edit, marked);
  };
  it("Tab adds a #, up to six", () => {
    expect(lvl("# ti|tle", false)).toBe("## ti|tle");
    expect(lvl("##### a|", false)).toBe("###### a|");
    expect(lvl("###### a|", false)).toBe("###### a|");
    expect(lvl("#|", false)).toBe("##|");
  });
  it("Shift+Tab removes a #, then the heading", () => {
    expect(lvl("## ti|tle", true)).toBe("# ti|tle");
    expect(lvl("# ti|tle", true)).toBe("ti|tle");
    expect(lvl("#|", true)).toBe("|");
    expect(lvl("|# 제목", true)).toBe("|제목");
  });
  it("leaves other lines, selections and fenced code to the normal rules", () => {
    expect(lvl("plain|", false)).toBe("<none>");
    expect(lvl("#tag|", false)).toBe("<none>");
    expect(lvl("[[# a]]", false)).toBe("<none>");
    expect(lvl("```\n# a|\n```", false)).toBe("<none>");
  });
});
