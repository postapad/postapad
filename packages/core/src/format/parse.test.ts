import { describe, expect, it } from "vitest";
import { BOM } from "./constants";
import { MetadataEditError, updateMetadata } from "./edit";
import { firstLineEnding, splitLines } from "./lines";
import { normalizeTopics, parseNote, replaceBody, serializeNote, topicKey } from "./parse";

describe("splitLines / firstLineEnding (§2.2)", () => {
  it("keeps LF, CRLF and lone CR", () => {
    const text = "a\r\nb\nc\rd";
    const lines = splitLines(text);
    expect(lines.map((l) => [l.text, l.eol])).toEqual([
      ["a", "\r\n"],
      ["b", "\n"],
      ["c", "\r"],
      ["d", ""],
    ]);
    expect(lines.map((l) => l.text + l.eol).join("")).toBe(text);
    expect(splitLines("")).toEqual([]);
    expect(splitLines("x\n").length).toBe(1);
  });
  it("finds the first line ending", () => {
    expect(firstLineEnding("a\rb\r\n")).toBe("\r");
    expect(firstLineEnding("a\r\nb\n")).toBe("\r\n");
    expect(firstLineEnding("no ending")).toBe("\n");
  });
});

describe("frontmatter recognition (§3.1)", () => {
  const state = (t: string) => parseNote(t).metadata.state;
  it("allows trailing spaces and tabs on delimiter lines", () => {
    const n = parseNote("--- \t\ntitle: x\n---\t\nbody");
    expect(n.metadata.state).toBe("valid");
    expect(n.source.frontmatter?.open).toBe("--- \t\n");
    expect(n.source.frontmatter?.close).toBe("---\t\n");
    expect(n.source.body).toBe("body");
  });
  it("requires the block at the very top (after an optional BOM)", () => {
    expect(state("\n---\ntitle: x\n---\n")).toBe("none");
    expect(state(" ---\ntitle: x\n---\n")).toBe("none");
    expect(state(BOM + "---\ntitle: x\n---\n")).toBe("valid");
    expect(state(BOM + BOM + "---\ntitle: x\n---\n")).toBe("none");
  });
  it("does not close on `...` or `----` and needs a closing line", () => {
    expect(state("---\ntitle: x\n...\nbody\n")).toBe("none");
    expect(state("---\ntitle: x\n----\nbody\n")).toBe("none");
    expect(state("---")).toBe("none");
    expect(state("---\n")).toBe("none");
  });
  it("closes at the first delimiter line, also at end of file and with CR endings", () => {
    const n = parseNote("---\rtitle: x\r---\r---\rbody");
    expect(n.metadata.state).toBe("valid");
    expect(n.source.body).toBe("---\rbody");
    expect(n.metadata.known.title).toBe("x");
    expect(parseNote("---\n---").source.frontmatter?.close).toBe("---");
  });
  it("keeps the blank line after the block in the body", () => {
    expect(parseNote("---\na: 1\n---\n\nbody").source.body).toBe("\nbody");
  });
});

describe("overview key (§3.3)", () => {
  it("reads a boolean, treats a string as invalid and keeps both byte-exact", () => {
    const ok = "---\nid: 01JFD3Q8ZK7W2N5V9XGMRT4B7D\noverview: true\nx: 1\n---\n# T\n";
    const bad = '---\noverview: "yes"\n---\n';
    expect(parseNote(ok).metadata.known.overview).toBe(true);
    expect(parseNote(bad).metadata.known.overview).toBeUndefined();
    expect(parseNote(bad).metadata.invalidKeys).toEqual(["overview"]);
    expect(serializeNote(parseNote(ok).source)).toBe(ok);
    expect(serializeNote(parseNote(bad).source)).toBe(bad);
  });
});

describe("metadata typing (§3.3, §7)", () => {
  it("treats wrong-typed values as absent and lists them", () => {
    const n = parseNote(
      "---\ntitle: 12\ntopics: [a, 2]\ncode: 3\npinned: yes\ncolor: [x]\nsource: ~\n---\n",
    );
    expect(n.metadata.known).toEqual({});
    expect(n.metadata.invalidKeys).toEqual([
      "title",
      "topics",
      "code",
      "pinned",
      "color",
      "source",
    ]);
  });
  it("trims topics by the 25 White_Space characters (Terms)", () => {
    expect(topicKey("\u0085A　")).toBe("a");
    expect(topicKey(" a ")).toBe("a");
    expect(topicKey("﻿a")).toBe("﻿a");
    expect(normalizeTopics(["\u0085x", "X", "​y"])).toEqual(["x", "​y"]);
  });

  it("accepts block and flow topics, dedupes by trimmed NFC case-folded key", () => {
    const n = parseNote("---\ntopics:\n- Home\n-  home \n- ''\n- \u1112\u1161\u11ab\n- 한\n---\n");
    expect(n.metadata.known.topics).toEqual(["Home", "한"]);
    expect(topicKey(" STRASSE ")).toBe(topicKey("straße"));
    expect(normalizeTopics(["a", "A", " ", "b"])).toEqual(["a", "b"]);
  });
  it("marks unsupported or invalid versions read-only", () => {
    expect(parseNote("---\npostapad: 1\n---\n").readOnly).toBeNull();
    expect(parseNote("---\npostapad: 2\n---\n").readOnly).toBe("unsupported-version");
    expect(parseNote("---\npostapad: 0\n---\n").readOnly).toBe("unsupported-version");
    expect(parseNote("---\npostapad: one\n---\n").readOnly).toBe("unsupported-version");
    expect(parseNote("---\nid: x\n---\n").readOnly).toBeNull();
  });
  it("accepts a lower-case id and fractional seconds", () => {
    const n = parseNote(
      "---\nid: 01jfd3q8zk7w2n5v9xgmrt4b6c\ncreated: 2026-12-05T04:20:00.5Z\n---\n",
    );
    expect(n.id).toBe("01jfd3q8zk7w2n5v9xgmrt4b6c");
    expect(n.metadata.known.created).toBe("2026-12-05T04:20:00.5Z");
  });
  it("reports entry offsets into the whole text", () => {
    const text = BOM + "---\r\na: 1\r\nb:\r\n  - x\r\n---\r\n";
    const n = parseNote(text);
    expect(n.entries.map((e) => text.slice(e.from, e.to))).toEqual(["a: 1\r\n", "b:\r\n  - x\r\n"]);
  });
  it("replaces the body without touching the rest", () => {
    const n = parseNote(BOM + "---\r\na: 1\r\n---\r\nold");
    expect(replaceBody(n.source, "new\n")).toBe(BOM + "---\r\na: 1\r\n---\r\nnew\n");
  });
});

// Seeded PRNG for reproducible fuzzing.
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

const VOCAB = [
  "",
  " ",
  "---",
  "--- ",
  "---\t",
  "----",
  "...",
  "===",
  "```",
  "```js",
  "~~~",
  "````",
  "    code",
  "# Heading",
  "Setext",
  "- [ ] task [중요]",
  "- [x] done",
  "~~[긴급]~~ resolved",
  "한국어 본문",
  "\u1112\u1161\u11ab NFD",
  "id: 01JFD3Q8ZK7W2N5V9XGMRT4B6C",
  "title: Fuzz",
  "title: [broken",
  "topics:",
  "  - a",
  "- b",
  "postapad: 1",
  "postapad: 2",
  "# comment",
  "key: value # c",
  '"quoted": "x"',
  "summary: |",
  "  block",
  "\tTab",
  "a: b: c",
  "[[link]]",
  "-key: x",
  "- ",
  "-",
  "  # indented comment",
  "id: not-a-ulid",
  "pinned: true # c",
  "nested:",
  "  k: v",
  "  - z",
  "title: 'single # quoted'",
  "list: [a, 'b, c']  # c",
];
const ENDINGS = ["\n", "\n", "\n", "\r\n", "\r\n", "\r", ""];

function randomFile(rnd: () => number): string {
  const pick = <T>(xs: readonly T[]): T => xs[Math.floor(rnd() * xs.length)] as T;
  let text = rnd() < 0.15 ? BOM : "";
  if (rnd() < 0.6) text += "---" + pick(["\n", "\r\n", "\r"]);
  const n = Math.floor(rnd() * 14);
  for (let i = 0; i < n; i++) text += pick(VOCAB) + pick(ENDINGS);
  return text;
}

describe("seeded fuzz: byte-exact round trip", () => {
  it("serialize(parse(f)) === f for 3000 random files", () => {
    const rnd = mulberry32(42);
    for (let k = 0; k < 3000; k++) {
      const text = randomFile(rnd);
      const n = parseNote(text);
      expect(serializeNote(n.source), JSON.stringify(text)).toBe(text);
      if (n.source.frontmatter) {
        expect(n.source.frontmatter.open.startsWith("---")).toBe(true);
      }
    }
  });

  it("set + remove of an absent key restores the file; edits never touch the body", () => {
    const rnd = mulberry32(7);
    let edited = 0;
    for (let k = 0; k < 3000; k++) {
      const text = randomFile(rnd);
      const n = parseNote(text);
      let out: string;
      try {
        out = updateMetadata(text, { archived: true, title: "퍼즈: 제목" });
      } catch (e) {
        expect(e).toBeInstanceOf(MetadataEditError);
        const reason = (e as MetadataEditError).reason;
        // Only the documented refusals; the unsafe-edit safety net must never fire.
        expect(
          ["unsupported-version", "invalid-frontmatter", "invalid-id"],
          JSON.stringify(text),
        ).toContain(reason);
        continue;
      }
      edited++;
      const m = parseNote(out);
      expect(m.source.body, JSON.stringify(text)).toBe(n.source.body);
      expect(m.source.bom).toBe(n.source.bom);
      expect(m.metadata.known.archived).toBe(true);
      expect(m.metadata.known.title).toBe("퍼즈: 제목");
      expect(m.metadata.unknownKeys).toEqual(n.metadata.unknownKeys);
      const had = new Set(n.entries.map((e) => e.key));
      if (n.metadata.state === "valid" && !had.has("archived") && !had.has("title")) {
        expect(updateMetadata(out, { archived: null, title: null }), JSON.stringify(text)).toBe(
          text,
        );
      }
    }
    expect(edited).toBeGreaterThan(500);
  });
});
