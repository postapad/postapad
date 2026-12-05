import { describe, expect, it } from "vitest";
import { createNoteText } from "./edit";
import { trimWhitespace } from "./lines";
import { parseNote } from "./parse";
import type { Ulid } from "./types";
import {
  MAX_YAML_DEPTH,
  formatYamlString,
  needsQuoting,
  parseYamlDocument,
  quoteYamlString,
  resolvePlain,
  trailingCommentStart,
} from "./yaml";

const doc = (yaml: string) => parseYamlDocument(yaml.split("\n"));
const valid = (yaml: string) => doc(yaml).ok;

describe("resolvePlain (YAML 1.2 core)", () => {
  it("keeps YAML 1.1 booleans and dates as strings", () => {
    for (const s of ["yes", "no", "on", "off", "Yes", "2026-12-05", "2026-12-05T13:20:00+09:00"]) {
      expect(resolvePlain(s)).toEqual({ type: "str", value: s });
    }
  });
  it("resolves core types", () => {
    expect(resolvePlain("true")).toEqual({ type: "bool", value: true });
    expect(resolvePlain("FALSE")).toEqual({ type: "bool", value: false });
    expect(resolvePlain("")).toEqual({ type: "null" });
    expect(resolvePlain("~")).toEqual({ type: "null" });
    expect(resolvePlain("12")).toEqual({ type: "int", value: 12 });
    expect(resolvePlain("0x1F")).toEqual({ type: "int", value: 31 });
    expect(resolvePlain("0o17")).toEqual({ type: "int", value: 15 });
    expect(resolvePlain("1e3")).toEqual({ type: "float", value: 1000 });
    expect(resolvePlain(".inf").type).toBe("float");
  });
});

describe("needsQuoting (§3.4)", () => {
  it("quotes the cases listed in the spec", () => {
    const quoted = [
      "",
      " lead",
      "trail ",
      "a: b",
      "a #b",
      "line\nbreak",
      "tab\there",
      "-dash",
      "?q",
      ":c",
      ",",
      "[x",
      "]x",
      "{x",
      "}x",
      "#x",
      "&x",
      "*x",
      "!x",
      "|x",
      ">x",
      "'x",
      '"x',
      "%x",
      "@x",
      "`x",
      "yes",
      "off",
      "null",
      "~",
      "12",
      "1e3",
      "2026-12-05",
      "true",
      "3.14",
      "ends:",
    ];
    for (const s of quoted) expect(needsQuoting(s), JSON.stringify(s)).toBe(true);
  });
  it("leaves unambiguous strings plain", () => {
    for (const s of ["Shopping ideas", "장보기 목록", "a:b", "C#", "plan.txt", "x-y", "2nd try"]) {
      expect(needsQuoting(s), s).toBe(false);
    }
  });
  it("quotes flow indicators only in flow context", () => {
    expect(needsQuoting("a, b")).toBe(false);
    expect(needsQuoting("a, b", true)).toBe(true);
    expect(needsQuoting("x[1]", true)).toBe(true);
  });
  it("writes JSON-style escapes", () => {
    expect(formatYamlString('say "hi"\n')).toBe('"say \\"hi\\"\\n"');
    const ls = String.fromCharCode(0x2028);
    expect(formatYamlString(`a${ls}b`)).toBe('"a\\u2028b"');
  });
});

// Seeded PRNG for reproducible random strings.
function mulberry32(seed: number): () => number {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

describe("written strings read back exactly", () => {
  const pieces = [
    "a",
    "Z",
    " ",
    "  ",
    ":",
    ": ",
    "#",
    " #",
    "-",
    "- ",
    "?",
    ",",
    "[",
    "]",
    "{",
    "}",
    '"',
    "'",
    "\\",
    "\t",
    "\n",
    "\r",
    "\r\n",
    "\u0000",
    "\u007f",
    "\u0085",
    String.fromCharCode(0x2028),
    String.fromCharCode(0xfeff),
    "중요",
    "한",
    "\u1100\u1161",
    "😀",
    "0",
    "12",
    "e",
    ".",
    "yes",
    "null",
    "~",
    "true",
    "&",
    "*",
    "!",
    "|",
    ">",
    "%",
    "@",
    "`",
    "---",
    "...",
  ];
  it("for titles and topics (seeded, 3000 cases)", () => {
    const rnd = mulberry32(20261205);
    for (let n = 0; n < 3000; n++) {
      let s = "";
      const len = Math.floor(rnd() * 6);
      for (let i = 0; i < len; i++) s += pieces[Math.floor(rnd() * pieces.length)]!;
      const text = createNoteText(
        {
          id: "01JFD3Q8ZK7W2N5V9XGMRT4B6C" as Ulid,
          created: "2026-12-05T13:20:00+09:00",
          updated: "2026-12-05T13:20:00+09:00",
          title: s,
          topics: [s, "x"],
          source: s,
        },
        "body\n",
      );
      const note = parseNote(text);
      expect(note.metadata.state, JSON.stringify(s)).toBe("valid");
      expect(note.metadata.known.title, JSON.stringify(s)).toBe(s);
      expect(note.metadata.known.source).toBe(s);
      const t = trimWhitespace(s);
      const expectedTopics = t === "" ? ["x"] : t.toLowerCase() === "x" ? [t] : [t, "x"];
      expect(note.metadata.known.topics, JSON.stringify(s)).toEqual(expectedTopics);
    }
  });
});

describe("parseYamlDocument validity (§3.2)", () => {
  it("accepts empty, comment-only and mapping documents", () => {
    expect(valid("")).toBe(true);
    expect(valid("# only a comment\n\n")).toBe(true);
    expect(valid("a: 1\nb: two")).toBe(true);
  });
  it("rejects scalars, lists and duplicate keys", () => {
    expect(valid("Meeting notes")).toBe(false);
    expect(valid("- a\n- b")).toBe(false);
    expect(valid("a: 1\na: 2")).toBe(false);
    expect(valid('a: 1\n"a": 2')).toBe(false);
  });
  it("rejects syntax errors", () => {
    expect(valid("a: [1, 2")).toBe(false);
    expect(valid('a: "open')).toBe(false);
    expect(valid("a: b: c")).toBe(false);
    expect(valid("a:\n\tb: 1")).toBe(false);
    expect(valid("a: 1\n  b: 2")).toBe(false);
    expect(valid("a: |\n  x\n y")).toBe(false);
    expect(valid("a:\n  b: 1\n  b: 2")).toBe(false);
    expect(valid("a: {x: 1, x: 2}")).toBe(false);
    expect(valid('a: "x" y')).toBe(false);
  });
  it("limits nesting to MAX_YAML_DEPTH lists and mappings, flow or block", () => {
    const flow = (n: number) => "[".repeat(n) + "x" + "]".repeat(n);
    const map = (n: number) => "{a: ".repeat(n) + "x" + "}".repeat(n);
    const blockSeq = (n: number) => "  " + "- ".repeat(n) + "x";
    const blockMap = (n: number) =>
      Array.from({ length: n }, (_, i) => `${" ".repeat(i + 1)}k${i}:`).join("\n") + " x";
    for (const [make, inline] of [
      [flow, true],
      [map, true],
      [blockSeq, false],
      [blockMap, false],
    ] as const) {
      const text = (n: number) => (inline ? `a: ${make(n)}` : `a:\n${make(n)}`);
      expect(valid(text(MAX_YAML_DEPTH))).toBe(true);
      expect(valid(text(MAX_YAML_DEPTH + 1))).toBe(false);
    }
    // Mixed: a flow list inside a block list counts both.
    expect(valid(`a:\n  - ${flow(MAX_YAML_DEPTH - 1)}`)).toBe(true);
    expect(valid(`a:\n  - ${flow(MAX_YAML_DEPTH)}`)).toBe(false);
  });
  it("never overflows the stack on deep or long input", () => {
    expect(valid(`a: ${"[".repeat(100_000)}`)).toBe(false);
    expect(valid(`a:\n${"- ".repeat(100_000)}x`)).toBe(false);
    expect(valid(`a: [${"&x ".repeat(100_000)}y]`)).toBe(true);
    expect(valid(`a: [${"!t ".repeat(50_000)}*y]`)).toBe(true);
  });
  it("accepts nested and multi-line values", () => {
    expect(valid("a:\n  b: 1\n  c:\n    - x\n    - y: 1\n      z: 2")).toBe(true);
    expect(valid("a:\n- x\n- y")).toBe(true);
    expect(valid("a: |-\n  line 1\n\n  line 2\nb: 1")).toBe(true);
    expect(valid('a: "multi\n  line"')).toBe(true);
    expect(valid("a: plain\n  continued\n  # comment")).toBe(true);
    expect(valid("a: [x,\n  y]  # c")).toBe(true);
    expect(valid("a: &anchor 1\nb: *anchor\nc: !tag x")).toBe(true);
    expect(valid("a:\n# interior comment\n- x")).toBe(true);
  });
  it("computes extents per §3.4", () => {
    const d = doc("a: 1\n# lone\nb:\n  - x\n\n  - y\n\n# trailing\nc: |\n  t\n");
    expect(d.ok).toBe(true);
    if (!d.ok) return;
    expect(d.entries.map((e) => [e.key, e.line, e.lineCount])).toEqual([
      ["a", 0, 1],
      ["b", 2, 4],
      ["c", 8, 2],
    ]);
  });
  it("leaves trailing comment lines to no key, except block scalar content", () => {
    const d = doc("a: 1\n  # about a\nb: |\n  text\n  # content\nc: -x\n-key: 2");
    expect(d.ok && d.entries.map((e) => [e.key, e.lineCount])).toEqual([
      ["a", 1],
      ["b", 3],
      ["c", 1],
      ["-key", 1],
    ]);
  });
  it("includes an interior column-1 comment in the key it splits", () => {
    const d = doc("topics:\n# note\n- a\nnext: 1");
    expect(d.ok && d.entries.map((e) => e.lineCount)).toEqual([3, 1]);
  });
  it("decodes values", () => {
    const n = parseNote(
      "---\nt1: \"a\\tb\\u00e9\"\nt2: 'it''s'\nt3: >\n  folded\n  text\n\n  next\nt4: |\n  keep\n   indent\n---\n",
    );
    expect(n.metadata.state).toBe("valid");
    // Values of unknown keys are not exposed; check through a known key instead.
    const k = parseNote("---\ntitle: >-\n  folded\n  text\n---\n");
    expect(k.metadata.known.title).toBe("folded text");
    const l = parseNote("---\ntitle: |\n  keep\n   indent\n---\n");
    expect(l.metadata.known.title).toBe("keep\n indent\n");
    const q = parseNote("---\ntitle: 'it''s'\n---\n");
    expect(q.metadata.known.title).toBe("it's");
    const d = parseNote('---\ntitle: "a\\tb\\u00e9\\x41"\n---\n');
    expect(d.metadata.known.title).toBe("a\tb\u00e9A");
    const p = parseNote("---\ntitle: one\n  two\n\n  three # c\n---\n");
    expect(p.metadata.known.title).toBe("one two\nthree");
  });
});

describe("trailingCommentStart", () => {
  it("finds comments outside quotes", () => {
    expect(trailingCommentStart(" x   # c")).toBe(2);
    expect(trailingCommentStart(' "a # b" # c')).toBe(8);
    expect(trailingCommentStart(" 'a # b'")).toBe(-1);
    expect(trailingCommentStart(" C#")).toBe(-1);
    expect(trailingCommentStart(" [a, '#'] # c")).toBe(9);
  });

  it("ends a quoted value at its closing quote, not at an escaped quote", () => {
    expect(trailingCommentStart(" 'a '' # x'")).toBe(-1);
    expect(trailingCommentStart(" 'a '' # x' # c")).toBe(11);
    expect(trailingCommentStart(' "a \\" # x" # c')).toBe(11);
    expect(trailingCommentStart(" {k: 'v # w'}\t# c")).toBe(13);
  });

  it("treats quotes inside a plain scalar as text", () => {
    expect(trailingCommentStart(" a 'b # c")).toBe(5);
    expect(trailingCommentStart(' say "hi # c')).toBe(8);
  });

  it("returns the start of the whitespace for an empty value", () => {
    expect(trailingCommentStart("   # later")).toBe(0);
  });
});

describe("quoting with Unicode whitespace and special characters (§3.4)", () => {
  it("quotes leading or trailing whitespace of any of the 25 kinds, not U+200B or U+FEFF", () => {
    for (const ws of [" ", " ", " ", " ", " ", "　", "\u000b"]) {
      expect(needsQuoting(`${ws}x`), JSON.stringify(ws)).toBe(true);
      expect(needsQuoting(`x${ws}`), JSON.stringify(ws)).toBe(true);
    }
    expect(needsQuoting("a b")).toBe(false);
    expect(needsQuoting("​x")).toBe(false);
  });

  it("writes lower-case \\u escapes, including U+FFFE and U+FFFF", () => {
    expect(formatYamlString("a\u007fb")).toBe('"a\\u007fb"');
    expect(formatYamlString("a﻿b")).toBe('"a\\ufeffb"');
    expect(formatYamlString("a￾b")).toBe('"a\\ufffeb"');
    expect(formatYamlString("a\u001bb")).toBe('"a\\u001bb"');
  });

  it("reads surrogate escapes: a high + low pair is one character, any other is U+FFFD", () => {
    const title = (v: string) => parseNote(`---\ntitle: "${v}"\n---\n`).metadata.known.title;
    expect(title("\\ud83d\\ude00 x")).toBe("\u{1F600} x");
    expect(title("\\U0000D83D\\U0000DE00")).toBe("\u{1F600}");
    expect(title("\\uD83D")).toBe("\uFFFD");
    expect(title("\\ude00\\ud83d x\\ud83d\\n")).toBe("\uFFFD\uFFFD x\uFFFD\n");
  });

  it("writes unpaired surrogates as U+FFFD", () => {
    expect(formatYamlString("a\ud800b")).toBe("a�b");
    expect(formatYamlString("\udc00")).toBe("�");
    expect(quoteYamlString("x\ud800")).toBe('"x�"');
    expect(formatYamlString("😀")).toBe("😀");
  });
});

describe("linear time on long frontmatter lines", () => {
  it("parses long runs of spaces quickly", () => {
    const spaces = " ".repeat(200_000);
    const t0 = Date.now();
    expect(doc(`title: a${spaces}b`).ok).toBe(true);
    expect(doc(`topics: [a${spaces}b]`).ok).toBe(true);
    expect(doc(`title: "${"ab\n  ".repeat(20_000)}x"`).ok).toBe(true);
    expect(Date.now() - t0).toBeLessThan(2000);
  });
});

describe("keep-chomping block scalars (|+)", () => {
  it("read the blank lines after their extent as part of the value", () => {
    const d = doc("title: |+\n  foo\n\n\nx: 1");
    expect(d.ok && d.entries[0]!.value).toEqual({
      kind: "scalar",
      style: "literal",
      text: "foo\n\n\n",
    });
    expect(d.ok && d.entries[0]!.lineCount).toBe(2);
  });
});

describe("block scalars nested in mappings and lists", () => {
  const lf = (...lines: string[]) => lines.join("\n");
  const first = (yaml: string) => {
    const d = doc(yaml);
    if (!d.ok) throw new Error(d.error);
    return d.entries[0]!;
  };

  it("hand the blank lines after a nested |+ to the value", () => {
    for (const header of ["|+", ">+", "|2+", "|+2"]) {
      const e = first(lf("a:", `  b: ${header}`, "    t", "", "", "c: 1"));
      expect(e.trailingBlank).toBe(2);
      expect(e.lineCount).toBe(3);
    }
    const seq = first(lf("a:", "  - |+", "    t", "", "c: 1"));
    expect(seq.trailingBlank).toBe(1);
    expect(seq.value).toEqual({
      kind: "seq",
      items: [{ kind: "scalar", style: "literal", text: "t\n\n" }],
    });
    expect(first(lf("a:", "  - k: |+", "      t", "", "c: 1")).trailingBlank).toBe(1);
    expect(first(lf("a:", "  b:", "    c: >+", "      t", "", "", "", "d: 1")).trailingBlank).toBe(
      3,
    );
  });

  it("leave other chomping, and a |+ that does not end the value, alone", () => {
    for (const header of ["|", "|-", ">", ">-"]) {
      expect(first(lf("a:", `  b: ${header}`, "    t", "", "c: 1")).trailingBlank).toBe(0);
    }
    expect(first(lf("a:", "  b: |+", "    t", "  d: 1", "", "c: 1")).trailingBlank).toBe(0);
    expect(first(lf("a:", "  b: |+", "    t", "  d: [x]", "", "c: 1")).trailingBlank).toBe(0);
    expect(first(lf("a:", "  b: |+", "    t", "  d:", "", "c: 1")).trailingBlank).toBe(0);
    expect(first(lf("a: |+", "  t", "", "c: 1")).trailingBlank).toBe(1);
    expect(first(lf("a: |+", "  t")).trailingBlank).toBe(0);
  });

  it("read |+, |- and > inside nested maps and keep their lines in the extent", () => {
    const yaml = lf(
      "a:",
      "  keep: |+",
      "    one",
      "",
      "  strip: |-",
      "    two",
      "",
      "  fold: >",
      "    three",
      "    four",
      "",
      "    five",
      "b: 1",
    );
    const e = first(yaml);
    expect(e.value).toEqual({ kind: "map", keys: ["keep", "strip", "fold"] });
    expect(e.lineCount).toBe(12);
    expect(e.trailingBlank).toBe(0);
  });

  it("stay linear with many nested keep scalars", () => {
    const rows = (n: number) =>
      "a:\n" + Array.from({ length: n }, (_, i) => `  k${i}: |+\n    t\n\n\n`).join("") + "z: 1";
    const time = (n: number) => {
      const lines = rows(n).split("\n");
      const t0 = performance.now();
      expect(parseYamlDocument(lines).ok).toBe(true);
      return performance.now() - t0;
    };
    time(1000);
    expect(time(20_000)).toBeLessThan(1500);
  });
});
