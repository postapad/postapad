import { describe, expect, it } from "vitest";
import {
  deriveTitle,
  findCheckboxes,
  findLabels,
  markdownBody,
  renameLabel,
  renameNoteLabel,
  resolveLabel,
  resolveNoteLabel,
  toggleCheckbox,
  toggleNoteCheckbox,
  unresolveLabel,
  unresolveNoteLabel,
} from "./index";
import { MetadataEditError } from "../format/edit";
import { parseNote } from "../format/parse";

const SET = ["중요", "긴급", "idea"];
const names = (b: string) => findLabels(b, SET).map((l) => `${l.name}${l.resolved ? "!" : ""}`);

describe("findLabels", () => {
  it("finds open and resolved labels with offsets", () => {
    const b = "a [중요] b ~~[긴급]~~ c";
    const l = findLabels(b, SET);
    expect(l).toEqual([
      { name: "중요", resolved: false, from: 2, to: 6 },
      { name: "긴급", resolved: true, from: 11, to: 15 },
    ]);
    expect(b.slice(l[0]!.from, l[0]!.to)).toBe("[중요]");
  });
  it("only defined names, NFC-insensitive, case-sensitive", () => {
    expect(names("[maybe] [Idea] [idea]")).toEqual(["idea"]);
    expect(names("[식]")).toEqual([]);
    expect(findLabels("[중요]", ["중요"])).toHaveLength(1);
    expect(findLabels("[중요]", [])).toEqual([]);
  });
  it("skips code spans, fences (also unclosed), indented code, escapes, links, images", () => {
    expect(names("`[idea]` ``a ` [idea]`` x")).toEqual([]);
    expect(names("```\n[idea]\n```\n[중요]")).toEqual(["중요"]);
    expect(names("~~~\n[idea]\n~~~ \n[중요]")).toEqual(["중요"]);
    expect(names("[중요]\n\n```\n[idea]\n[긴급]")).toEqual(["중요"]);
    expect(names("para\n\n    [idea]\n\n[긴급]")).toEqual(["긴급"]);
    expect(names("\\[idea] [idea](u) ![idea](p) [idea][r] [x [idea] y](u)\n\n[r]: u")).toEqual([]);
    expect(names("[idea][nodef] [idea][]")).toEqual(["idea", "idea"]);
    expect(names("[idea]\n\n[idea]: http://x")).toEqual([]);
    expect(names("> ```\n> [idea]\n> ```\n> [중요]")).toEqual(["중요"]);
  });
  it("task markers are not labels, text after them is", () => {
    expect(
      findLabels("- [ ] [idea]\n- [x] [중요]", ["x", "idea", "중요"]).map((l) => l.name),
    ).toEqual(["idea", "중요"]);
  });
  it("wider strikethrough resolves; single tildes and spaced tildes do not", () => {
    expect(names("~~a [idea] b~~")).toEqual(["idea!"]);
    expect(names("~~ [idea] ~~")).toEqual(["idea"]);
    expect(names("~[idea]~")).toEqual(["idea"]);
    expect(names("~~a\n[idea]\nb~~")).toEqual(["idea!"]);
    expect(names("~~a\n\n[idea]\n\nb~~")).toEqual(["idea"]);
  });
  it("works with CRLF and CR", () => {
    expect(names("[중요]\r\n~~[긴급]~~\r\n- [ ] [idea]\r\n")).toEqual(["중요", "긴급!", "idea"]);
    expect(names("[중요]\r~~[긴급]~~\r")).toEqual(["중요", "긴급!"]);
  });
});

describe("findCheckboxes", () => {
  it("extracts items with line, offsets, state and text", () => {
    const b = "x\n- [ ] one\n  * [X] 둘 [중요]\n1. [x] three\n> - [ ] quoted\n";
    const c = findCheckboxes(b);
    expect(c.map((i) => [i.line, i.checked, i.text])).toEqual([
      [1, false, "one"],
      [2, true, "둘 [중요]"],
      [3, true, "three"],
      [4, false, "quoted"],
    ]);
    for (const i of c) expect(b[i.from]).toBe("[");
    expect(b[c[1]!.offset]).toBe("X");
  });
  it("ignores non-tasks", () => {
    expect(findCheckboxes("[ ] bare\n- [ ]no space\n- [y] no\n```\n- [ ] code\n```")).toEqual([]);
    expect(findCheckboxes("para\n\n    - [ ] indented")).toEqual([]);
    expect(findCheckboxes("- [ ]")).toHaveLength(1);
  });
  it("nested list code indentation is not code", () => {
    expect(findCheckboxes("- a\n\n    - [ ] deep")).toHaveLength(1);
  });
});

describe("edit ops", () => {
  it("toggleCheckbox flips one character; out-of-range is a no-op", () => {
    expect(toggleCheckbox("- [ ] a\r\n- [x] b", 0)).toBe("- [x] a\r\n- [x] b");
    expect(toggleCheckbox("- [ ] a\r\n- [X] b", 1)).toBe("- [ ] a\r\n- [ ] b");
    expect(toggleCheckbox("- [ ] a", 5)).toBe("- [ ] a");
    expect(toggleCheckbox("- [ ] a", -1)).toBe("- [ ] a");
  });
  it("resolve / unresolve", () => {
    expect(resolveLabel("[중요] a", SET, 0)).toBe("~~[중요]~~ a");
    expect(resolveLabel("~~[중요]~~", SET, 0)).toBe("~~[중요]~~");
    expect(unresolveLabel("~~[중요]~~ a", SET, 0)).toBe("[중요] a");
    expect(unresolveLabel("~~ [중요] ~~", SET, 0)).toBe("~~ [중요] ~~");
    expect(unresolveLabel("~~a [중요]~~", SET, 0)).toBe("~~a [중요]~~");
    expect(unresolveLabel("[중요]", SET, 0)).toBe("[중요]");
    expect(resolveLabel("x", SET, 0)).toBe("x");
  });
  it("note-level ops keep BOM and frontmatter, and refuse read-only notes", () => {
    const fm = "---\r\nid: 01JFD3Q8ZK7W2N5V9XGMRT4B6C\r\npostapad: 1\r\n---\r\n";
    const BOM = String.fromCharCode(0xfeff);
    const t = `${BOM}${fm}- [ ] [중요] 할 일\r\n`;
    expect(toggleNoteCheckbox(t, 0)).toBe(`${BOM}${fm}- [x] [중요] 할 일\r\n`);
    const r = resolveNoteLabel(t, SET, 0);
    expect(r).toBe(`${BOM}${fm}- [ ] ~~[중요]~~ 할 일\r\n`);
    expect(unresolveNoteLabel(r, SET, 0)).toBe(t);
    const future = "---\nid: 01JFD3Q8ZK7W2N5V9XGMRT4B6C\npostapad: 99\n---\n- [ ] a\n";
    expect(() => toggleNoteCheckbox(future, 0)).toThrow(MetadataEditError);
  });
});

describe("code notes", () => {
  const fm = (code: string) =>
    `---\nid: 01JFDG2H4J6K8M0N2P4Q6R8S0T\n${code}postapad: 1\n---\n- [ ] [중요] ~~[긴급]~~\n`;
  it("have no Markdown body: whole-note edits change nothing", () => {
    for (const code of ["code: true\n", "code: python\n"]) {
      const text = fm(code);
      expect(markdownBody(parseNote(text))).toBe("");
      expect(toggleNoteCheckbox(text, 0)).toBe(text);
      expect(resolveNoteLabel(text, SET, 0)).toBe(text);
      expect(unresolveNoteLabel(text, SET, 1)).toBe(text);
      expect(renameNoteLabel(text, "중요", "핵심")).toEqual({ text, count: 0 });
    }
  });
  it("`false`, an empty language and an invalid value are not code", () => {
    for (const code of ["", "code: false\n", 'code: ""\n', "code: 3\n"]) {
      const text = fm(code);
      expect(markdownBody(parseNote(text))).toBe("- [ ] [중요] ~~[긴급]~~\n");
      expect(toggleNoteCheckbox(text, 0)).toBe(text.replace("[ ]", "[x]"));
    }
  });
});

describe("renameLabel", () => {
  it("renames open and resolved labels, only the name changes", () => {
    const r = renameLabel("a [idea] b ~~[idea]~~ c [other] `[idea]`\n", "idea", "생각");
    expect(r).toEqual({ text: "a [생각] b ~~[생각]~~ c [other] `[idea]`\n", count: 2 });
  });
  it("matches after NFC and skips fences, links and task markers", () => {
    const nfd = "중요".normalize("NFD");
    const body = `[${nfd}] [x](u) [중요](u)\n\n\`\`\`\n[중요]\n\`\`\`\n- [ ] [중요]\n`;
    const r = renameLabel(body, "중요", "핵심");
    expect(r.count).toBe(2);
    expect(r.text).toBe(`[핵심] [x](u) [중요](u)\n\n\`\`\`\n[중요]\n\`\`\`\n- [ ] [핵심]\n`);
  });
  it("leaves the text alone for the same name, an unwritable name or a link clash", () => {
    const t = "[a] x\n\n[b]: http://e\n";
    expect(renameLabel(t, "a", "a").count).toBe(0);
    expect(renameLabel(t, "a", "a".normalize("NFD")).count).toBe(0);
    for (const bad of ["", "x]", "[x", "a\nb", "a\rb"])
      expect(renameLabel(t, "a", bad).text).toBe(t);
    expect(renameLabel(t, "a", "b")).toEqual({ text: t, count: 0 });
  });
  it("merges into a name already in the text and refuses to change another label's state", () => {
    expect(renameLabel("[a] [b] ~~[b]~~\n", "a", "b")).toEqual({
      text: "[b] [b] ~~[b]~~\n",
      count: 1,
    });
    const strike = "~~[b] open, and [a]\n";
    expect(renameLabel(strike, "a", "x~~")).toEqual({ text: strike, count: 0 });
    expect(renameLabel(strike, "a", "x~").count).toBe(1);
  });
  it("note-level rename keeps BOM, frontmatter and \rLF, and refuses read-only notes", () => {
    const fm = "---\r\nid: 01JFD3Q8ZK7W2N5V9XGMRT4B6C\r\npostapad: 1\r\n---\r\n";
    const BOM = String.fromCharCode(0xfeff);
    const t = `${BOM}${fm}[중요] 할 일\r\n~~[중요]~~\r\n- [x] 끝\r\n`;
    const r = renameNoteLabel(t, "중요", "핵심");
    expect(r.count).toBe(2);
    expect(r.text).toBe(`${BOM}${fm}[핵심] 할 일\r\n~~[핵심]~~\r\n- [x] 끝\r\n`);
    expect(renameNoteLabel(t, "없음", "x")).toEqual({ text: t, count: 0 });
    const future = "---\nid: 01JFD3Q8ZK7W2N5V9XGMRT4B6C\npostapad: 99\n---\n[a]\n";
    expect(() => renameNoteLabel(future, "a", "b")).toThrow(MetadataEditError);
  });
});

describe("deriveTitle", () => {
  const t = (b: string) => deriveTitle(b);

  it("shows a note link as its display text", () => {
    const id = "01JFD3Q8ZK7W2N5V9XGMRT4B6C";
    expect(t(`# Trip [[${id}|Shopping ideas]]`)).toBe("Trip Shopping ideas");
    expect(t("[[Reading list#Plan]]")).toBe("Reading list");
    expect(t(`[[${id.toLowerCase()}]]`)).toBe(id);
    expect(t("`[[a]]` [[b|*c*]]")).toBe("[[a]] *c*");
    expect(t("[[ ]] [[|x]]")).toBe("[[ ]] [[|x]]");
  });
  it("heading or first paragraph line, markup removed, label brackets kept", () => {
    expect(t("# **Big** `title` #\nbody")).toBe("Big title");
    expect(t("Setext\n======\n")).toBe("Setext");
    expect(t("first line\nsecond")).toBe("first line");
    expect(t("[중요] 장보기")).toBe("[중요] 장보기");
    expect(t("[a link](http://x) and ![img](p)")).toBe("a link and img");
    expect(t("snake_case_word and *em* and ~~gone~~")).toBe("snake_case_word and em and gone");
    expect(t("\\*literal\\*")).toBe("*literal*");
  });
  it("lists, quotes and task markers", () => {
    expect(t("- [ ] buy milk")).toBe("buy milk");
    expect(t("> quoted")).toBe("quoted");
    expect(t("> - [x] both")).toBe("both");
    expect(t("1. ordered")).toBe("ordered");
  });
  it("skips code, rules, HTML, tables and blanks", () => {
    expect(t("```\ncode\n```\n---\n<div>x</div>\n\n| a | b |\n|---|---|\n| 1 | 2 |\n\ntext")).toBe(
      "text",
    );
    expect(t("<!-- c\nmore -->\n\n    indented\n\nreal")).toBe("real");
    expect(t("```\nunclosed")).toBe("Untitled");
  });
  it("Untitled for empty / blank / only-skipped; code mode uses first non-blank line", () => {
    expect(t("")).toBe("Untitled");
    expect(t("\n \n")).toBe("Untitled");
    expect(t("#\n")).toBe("Untitled");
    expect(deriveTitle("\n  let x = 1;  \nmore", { code: true })).toBe("let x = 1;");
    expect(deriveTitle("", { code: true })).toBe("Untitled");
  });
});

// Seeded fuzz: ops change only the target bytes, and are inverse where defined.
function rng(seed: number): () => number {
  let s = seed >>> 0;
  return () => {
    s = (Math.imul(s, 1664525) + 1013904223) >>> 0;
    return s / 2 ** 32;
  };
}
const PIECES = [
  "[중요]",
  "[긴급]",
  "[idea]",
  "[maybe]",
  "~~",
  "~",
  "`",
  "```",
  "~~~",
  "- [ ] ",
  "* [x] ",
  "1. [X] ",
  "> ",
  "    ",
  "\t",
  "\\",
  "[",
  "]",
  "(",
  ")",
  "![",
  "한글",
  "text ",
  " ",
  "\n",
  "\r\n",
  "\r",
  "\n\n",
  "[idea]: u",
  "# ",
  "|",
  "---",
  "<div>",
  "😀",
];

/** `~~` around [from, to) of `b` is GFM strikethrough: no letter or digit right outside it. */
function flanks(b: string, from: number, to: number): boolean {
  const ok = (c: string | undefined) => c === undefined || /^(?:\s|[!-/:-@[-`{-~]|\p{P})$/u.test(c);
  return (
    ok(Array.from(b.slice(Math.max(0, from - 2), from)).pop()) &&
    ok(Array.from(b.slice(to, to + 2))[0])
  );
}

function fuzz(pieces: readonly string[], seed: number, strict: boolean): void {
  const rand = rng(seed);
  for (let n = 0; n < 2000; n++) {
    let b = "";
    const len = 1 + Math.floor(rand() * 30);
    for (let i = 0; i < len; i++) b += pieces[Math.floor(rand() * pieces.length)]!;
    const boxes = findCheckboxes(b);
    for (let i = 0; i < boxes.length; i++) {
      const o = toggleCheckbox(b, i);
      const at = boxes[i]!.offset;
      expect(o.length).toBe(b.length);
      expect(o.slice(0, at) + o.slice(at + 1)).toBe(b.slice(0, at) + b.slice(at + 1));
      expect(toggleCheckbox(o, i)).toBe(
        b.slice(0, at) + (boxes[i]!.checked ? "x" : " ") + b.slice(at + 1),
      );
      expect(findCheckboxes(o).length).toBe(boxes.length);
    }
    const labels = findLabels(b, SET);
    for (let i = 0; i < labels.length; i++) {
      const l = labels[i]!;
      const r = resolveLabel(b, SET, i);
      if (l.resolved) expect(r).toBe(b);
      else {
        const wrapped = `${b.slice(0, l.from)}~~${b.slice(l.from, l.to)}~~${b.slice(l.to)}`;
        // Either exactly the wrap, or refused unchanged when neighbouring tildes would re-pair or
        // the wrap would not be GFM strikethrough (a letter right before or after the label).
        expect(r === wrapped || r === b).toBe(true);
        if (strict) expect(r).toBe(flanks(b, l.from, l.to) ? wrapped : b);
        if (r !== b) {
          const after = findLabels(r, SET);
          expect(after.length).toBe(labels.length);
          expect(after[i]!.resolved).toBe(true);
          if (strict) expect(unresolveLabel(r, SET, i)).toBe(b);
        }
      }
      const u = unresolveLabel(b, SET, i);
      if (u !== b) {
        expect(b.length - u.length).toBe(4);
        expect(l.resolved).toBe(true);
        expect(b.slice(0, l.from - 2)).toBe(u.slice(0, l.from - 2));
        expect(b.slice(l.to + 2)).toBe(u.slice(l.to - 2));
      }
    }
  }
}

describe("fuzz: edits touch only the target (seeded)", () => {
  it("2000 random bodies, any pieces", () => fuzz(PIECES, 20261205, false));
  it("2000 random bodies without tildes in the input: exact inverse", () =>
    fuzz(
      PIECES.filter((p) => !p.includes("~")),
      7,
      true,
    ));
});
