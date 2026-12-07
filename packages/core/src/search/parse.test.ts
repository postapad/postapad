import { afterEach, describe, expect, it, vi } from "vitest";
import {
  extractSearchFields,
  matchesSearchFilters,
  parseSearchDate,
  parseSearchQuery,
  type SearchDoc,
} from "./index";

const doc = (o: Partial<SearchDoc> = {}): SearchDoc => ({
  labels: [],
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

  it("matches labels, topics and colour", () => {
    expect(matchesSearchFilters(f("label:a"), doc({ labels: ["a"] }))).toBe(true);
    expect(matchesSearchFilters(f("label:a"), doc({ labels: ["b"] }))).toBe(false);
    expect(matchesSearchFilters(f("-label:a"), doc({ labels: ["b"] }))).toBe(true);
    expect(matchesSearchFilters(f("topic:Home"), doc({ topics: ["home"] }))).toBe(true);
    expect(matchesSearchFilters(f("color:red"), doc({ color: "red" }))).toBe(true);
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
    expect(matchesSearchFilters(f("label:a"), doc({ labels: null }))).toBe(false);
  });
});

describe("extractSearchFields", () => {
  it("finds bracket labels but not links, note links or tasks", () => {
    const r = extractSearchFields(
      "[중요] x ~~[Done]~~ [[note]] [t](u) [ref]: u\n- [ ] task\n[a][b]",
    );
    expect(r.labels.sort()).toEqual(["done", "중요"].sort());
  });

  it("does not take a checked task marker for a label", () => {
    const r = extractSearchFields("- [x] a\n  * [X] b\n1. [x] c\n> - [x] d\nsee [x] here");
    expect(r.labels).toEqual(["x"]);
    expect(extractSearchFields("- [x] a\n- [ ] b").labels).toEqual([]);
  });

  it("detects attachment links", () => {
    expect(extractSearchFields("![i](attachments/01/a.png)").hasAttachment).toBe(true);
    expect(extractSearchFields("[f](<../attachments/a b.pdf>)").hasAttachment).toBe(true);
    expect(extractSearchFields("see attachments/ folder").hasAttachment).toBe(false);
  });
});
