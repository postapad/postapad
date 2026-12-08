import { afterEach, describe, expect, it, vi } from "vitest";
import {
  extractSearchFields,
  matchesSearchFilters,
  parseSearchDate,
  parseSearchQuery,
  type SearchDoc,
  liveDateFacts,
} from "./index";

const doc = (o: Partial<SearchDoc> = {}): SearchDoc => ({
  labelCandidates: [],
  topics: [],
  color: "yellow",
  modified: 0,
  archived: false,
  pinned: false,
  hasAttachment: false,
  ...o,
});

describe("parseSearchQuery", () => {
  it("splits plain terms and folds them", () => {
    expect(parseSearchQuery("  Hello   WORLD ")).toEqual({
      terms: ["hello", "world"],
      filters: [],
    });
    expect(parseSearchQuery("").terms).toEqual([]);
  });

  it("reads operators, negation and Korean values", () => {
    const p = parseSearchQuery("meeting label:중요 -topic:집 is:archived has:attachment color:Red");
    expect(p.terms).toEqual(["meeting"]);
    expect(p.filters).toEqual([
      { negated: false, kind: "label", value: "중요" },
      { negated: true, kind: "topic", value: "집" },
      { negated: false, kind: "is", value: "archived" },
      { negated: false, kind: "has", value: "attachment" },
      { negated: false, kind: "color", value: "red" },
    ]);
  });

  it("reads quoted values and phrases", () => {
    const p = parseSearchQuery('topic:"my topic" "two words" label:"[긴급 건]"');
    expect(p.terms).toEqual(["two words"]);
    expect(p.filters).toEqual([
      { negated: false, kind: "topic", value: "my topic" },
      { negated: false, kind: "label", value: "긴급 건" },
    ]);
    expect(parseSearchQuery('topic:"open end').filters).toEqual([
      { negated: false, kind: "topic", value: "open end" },
    ]);
  });

  it("keeps unknown operators and invalid values as plain text", () => {
    expect(parseSearchQuery("foo:bar after:soon is:weird label: has:x -note").terms).toEqual([
      "foo:bar",
      "after:soon",
      "is:weird",
      "label:",
      "has:x",
      "-note",
    ]);
    expect(parseSearchQuery("http://example.com").terms).toEqual(["http://example.com"]);
  });

  it("is case-insensitive in operator names", () => {
    expect(parseSearchQuery("LABEL:A").filters).toHaveLength(1);
  });

  it("parses dates", () => {
    const p = parseSearchQuery("after:2026-01-15 before:2026-02");
    expect(p.filters).toEqual([
      { negated: false, kind: "after", time: new Date(2026, 0, 15).getTime() },
      { negated: false, kind: "before", time: new Date(2026, 1, 1).getTime() },
    ]);
  });
});

describe("parseSearchDate", () => {
  afterEach(() => vi.unstubAllEnvs());

  it("uses local time without an offset", () => {
    expect(parseSearchDate("2026-03-04")).toBe(new Date(2026, 2, 4).getTime());
    expect(parseSearchDate("2026-03-04 05:06")).toBe(new Date(2026, 2, 4, 5, 6).getTime());
    expect(parseSearchDate("2026-03-04T05:06:07")).toBe(new Date(2026, 2, 4, 5, 6, 7).getTime());
    expect(parseSearchDate("2026")).toBe(new Date(2026, 0, 1).getTime());
  });

  it("honours offsets", () => {
    const utc = Date.UTC(2026, 0, 15, 0, 0, 0);
    expect(parseSearchDate("2026-01-15T00:00Z")).toBe(utc);
    expect(parseSearchDate("2026-01-15T09:00+09:00")).toBe(utc);
    expect(parseSearchDate("2026-01-15T09:00+0900")).toBe(utc);
    expect(parseSearchDate("2026-01-15T09:00+09")).toBe(utc);
    expect(parseSearchDate("2026-01-14T19:00-05:00")).toBe(utc);
  });

  it("rejects impossible dates", () => {
    for (const bad of [
      "2026-02-30",
      "2026-13-01",
      "2026-00",
      "2026-01-15T24:00",
      "abc",
      "26-01-01",
      "2026-01-15T09:00+25:00",
    ])
      expect(parseSearchDate(bad), bad).toBeNull();
  });
});

describe("matchesSearchFilters", () => {
  const f = (q: string) => parseSearchQuery(q).filters;

  it("matches only defined labels, topics and colour", () => {
    const names = new Set(["a", "중요"]);
    const m = (q: string, d: SearchDoc) => matchesSearchFilters(f(q), d, undefined, names);
    expect(m("label:a", doc({ labelCandidates: ["a"] }))).toBe(true);
    expect(m("label:A", doc({ labelCandidates: ["a"] }))).toBe(true);
    expect(m("label:a", doc({ labelCandidates: ["b"] }))).toBe(false);
    // An undefined name in the note, or an operator naming an undefined label, matches nothing.
    expect(m("label:b", doc({ labelCandidates: ["b"] }))).toBe(false);
    expect(matchesSearchFilters(f("label:a"), doc({ labelCandidates: ["a"] }))).toBe(false);
    expect(m("-label:a", doc({ labelCandidates: ["b"] }))).toBe(true);
    expect(m("label:중요", doc({ labelCandidates: ["중요", "foo"] }))).toBe(true);
    expect(matchesSearchFilters(f("topic:Home"), doc({ topics: ["home"] }))).toBe(true);
    expect(matchesSearchFilters(f("color:red"), doc({ color: "red" }))).toBe(true);
  });

  it("judges dated lines with the note's local labels too", () => {
    const facts = [
      {
        kind: "due" as const,
        time: "2026-12-01",
        state: "plain" as const,
        brackets: [{ name: "draft", resolved: true }],
      },
    ];
    // [draft] is plain text without the local label, so the line still counts.
    expect(liveDateFacts(facts, new Set(["a"]))).toHaveLength(1);
    // As a local label it is resolved: the line is done and drops out.
    expect(liveDateFacts(facts, new Set(["a"]), ["Draft"])).toHaveLength(0);
  });

  it("counts a note's local labels in that note only", () => {
    const names = new Set(["a"]);
    const m = (q: string, d: SearchDoc) => matchesSearchFilters(f(q), d, undefined, names);
    expect(m("label:draft", doc({ labelCandidates: ["draft"], localLabels: ["draft"] }))).toBe(
      true,
    );
    expect(m("label:Draft", doc({ labelCandidates: ["draft"], localLabels: ["draft"] }))).toBe(
      true,
    );
    // Another note that only writes [draft] does not have it.
    expect(m("label:draft", doc({ labelCandidates: ["draft"] }))).toBe(false);
    // A local label the body does not use is not on the note.
    expect(m("label:draft", doc({ labelCandidates: [], localLabels: ["draft"] }))).toBe(false);
  });

  it("matches dates on last modified: after is inclusive, before exclusive", () => {
    const t = new Date(2026, 0, 15).getTime();
    expect(matchesSearchFilters(f("after:2026-01-15"), doc({ modified: t }))).toBe(true);
    expect(matchesSearchFilters(f("before:2026-01-15"), doc({ modified: t }))).toBe(false);
    expect(matchesSearchFilters(f("before:2026-01-16"), doc({ modified: t }))).toBe(true);
  });

  it("matches flags and treats unindexed fields as not matching", () => {
    expect(matchesSearchFilters(f("is:pinned"), doc({ pinned: true }))).toBe(true);
    expect(matchesSearchFilters(f("has:attachment"), doc({ hasAttachment: null }))).toBe(false);
    expect(
      matchesSearchFilters(f("label:a"), doc({ labelCandidates: null }), undefined, new Set(["a"])),
    ).toBe(false);
  });
});

describe("extractSearchFields", () => {
  it("detects attachment links", () => {
    expect(extractSearchFields("![i](attachments/01/a.png)").hasAttachment).toBe(true);
    expect(extractSearchFields("[f](<../attachments/a b.pdf>)").hasAttachment).toBe(true);
    expect(extractSearchFields("see attachments/ folder").hasAttachment).toBe(false);
    // An embedded attached file counts; a note embed, a plain `[[link]]` and code do not.
    const has = (body: string) => extractSearchFields(body).hasAttachment;
    expect(has("before\n\n![[report.pdf]]\n")).toBe(true);
    expect(has("![[01JABCDEFGHJKMNPQRSTVWXYZ0]]")).toBe(false);
    expect(has("a [[report.pdf]] link and ![x](https://e.com/a.png)")).toBe(false);
    expect(has("```\n![[report.pdf]]\n```")).toBe(false);
  });
});
