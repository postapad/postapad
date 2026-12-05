import { describe, expect, it } from "vitest";
import {
  matchScore,
  moveIndex,
  normalizeText,
  parseUsage,
  rankItems,
  recordUse,
} from "../src/commands/palette";

describe("normalizeText", () => {
  it("NFC-normalizes decomposed Hangul and folds case", () => {
    const nfd = "새로운 노트".normalize("NFD");
    expect(normalizeText(nfd)).toBe("새로운 노트");
    expect(normalizeText("  Show  SIDEBAR ")).toBe("show sidebar");
  });
});

describe("matchScore", () => {
  it("empty query matches everything", () => expect(matchScore("", "Zoom in")).toBe(0));
  it("orders exact > prefix > word start > substring > subsequence", () => {
    const exact = matchScore("zoom in", "Zoom in")!;
    const prefix = matchScore("zoom", "Zoom in")!;
    const word = matchScore("in", "Zoom in")!;
    const sub = matchScore("oo", "Zoom in")!;
    const seq = matchScore("zmn", "Zoom in")!;
    expect(exact).toBeGreaterThan(prefix);
    expect(prefix).toBeGreaterThan(word);
    expect(word).toBeGreaterThan(sub);
    expect(sub).toBeGreaterThan(seq);
  });
  it("returns null when not a subsequence", () => expect(matchScore("xyz", "Zoom in")).toBeNull());
  it("matches Hangul by syllable, initial text and subsequence", () => {
    expect(matchScore("새로", "새로운 노트")).not.toBeNull();
    expect(matchScore("새노", "새로운 노트")).not.toBeNull();
    expect(matchScore("키보드", "키보드 단축키")).toBeGreaterThan(
      matchScore("단축", "키보드 단축키")!,
    );
    expect(matchScore("닫기", "새로운 노트")).toBeNull();
  });
  it("matches decomposed input against composed titles and an unfinished syllable", () => {
    expect(matchScore("새로운".normalize("NFD"), "새로운 노트")).not.toBeNull();
    expect(matchScore("새롭", "새로운 노트")).toBeNull(); // different syllable, not a prefix
    expect(matchScore("새ㄹ", "새로운 노트")).not.toBeNull(); // half-typed syllable
  });
});

describe("rankItems", () => {
  const items = [
    { id: "a", title: "Zoom in" },
    { id: "b", title: "Zoom out" },
    { id: "c", title: "Show sidebar" },
  ];
  it("empty query: most used first, then most recent, then registry order", () => {
    expect(rankItems(items, "", {}).map((i) => i.id)).toEqual(["a", "b", "c"]);
    const usage = { c: { n: 3, last: 10 }, b: { n: 1, last: 20 }, a: { n: 1, last: 5 } };
    expect(rankItems(items, "", usage).map((i) => i.id)).toEqual(["c", "b", "a"]);
  });
  it("query: best match first, usage breaks ties, non-matches dropped", () => {
    expect(rankItems(items, "zoom", {}).map((i) => i.id)).toEqual(["a", "b"]);
    expect(rankItems(items, "zoom", { b: { n: 2, last: 1 } }).map((i) => i.id)).toEqual(["b", "a"]);
    expect(rankItems(items, "sidebar", {}).map((i) => i.id)).toEqual(["c"]);
    expect(rankItems(items, "qqq", {})).toEqual([]);
  });
  it("ranks Hangul titles", () => {
    const ko = [
      { id: "x", title: "사이드바 표시" },
      { id: "y", title: "확대" },
    ];
    expect(rankItems(ko, "표시", {}).map((i) => i.id)).toEqual(["x"]);
    expect(rankItems(ko, "ㅎ", {}).map((i) => i.id)).toEqual(["y"]);
  });
});

describe("usage", () => {
  it("recordUse increments and stamps", () => {
    const u1 = recordUse({}, "a", 100);
    const u2 = recordUse(u1, "a", 200);
    expect(u2.a).toEqual({ n: 2, last: 200 });
    expect(u1.a).toEqual({ n: 1, last: 100 });
  });
  it("recordUse caps the number of entries, dropping the oldest", () => {
    let u = {};
    for (let i = 0; i < 205; i++) u = recordUse(u, `c${i}`, i);
    expect(Object.keys(u)).toHaveLength(200);
    expect(u).not.toHaveProperty("c0");
    expect(u).toHaveProperty("c204");
  });
  it("parseUsage tolerates garbage", () => {
    expect(parseUsage(null)).toEqual({});
    expect(parseUsage("not json")).toEqual({});
    expect(parseUsage("[1]")).toEqual({});
    expect(parseUsage('{"a":{"n":2,"last":5},"b":{"n":"x"},"c":null}')).toEqual({
      a: { n: 2, last: 5 },
    });
  });
});

describe("moveIndex", () => {
  it("wraps", () => {
    expect(moveIndex(0, -1, 3)).toBe(2);
    expect(moveIndex(2, 1, 3)).toBe(0);
    expect(moveIndex(0, 1, 0)).toBe(0);
  });
});
