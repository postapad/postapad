import { describe, expect, it } from "vitest";
import {
  editDistance,
  mergeTopicInList,
  suggestTopics,
  topicExists,
  type TopicCandidate,
} from "./topic-suggest";
import { topicKey } from "../format/parse";

const t = (label: string, count: number): TopicCandidate => ({
  key: topicKey(label),
  label,
  count,
});
const keys = (q: string, topics: TopicCandidate[], exclude?: Set<string>) =>
  suggestTopics(q, topics, { exclude }).map((s) => s.label);

describe("suggestTopics", () => {
  it("offers the most used topics for an empty query, minus excluded ones", () => {
    const all = [t("a", 1), t("b", 5), t("c", 3)];
    expect(keys("", all)).toEqual(["b", "c", "a"]);
    expect(keys("  ", all, new Set(["b"]))).toEqual(["c", "a"]);
  });

  it("matches case-insensitively and NFC", () => {
    expect(suggestTopics("design", [t("Design", 2)])[0]?.kind).toBe("exact");
    expect(suggestTopics("Café", [t("café", 1)])[0]?.kind).toBe("exact");
  });

  it("finds prefix, substring and plural near-duplicates", () => {
    const all = [t("project", 4), t("projects", 1), t("prose", 9), t("my-project-x", 2)];
    expect(keys("proj", all)).toEqual(["project", "projects", "my-project-x"]);
    expect(keys("projectz", all)).toContain("project");
    expect(keys("project", all)[0]).toBe("project");
  });

  it("is Hangul-aware: plural suffix, half-typed syllable and jamo typos", () => {
    const all = [t("프로젝트", 3), t("프로그램", 2), t("회의", 1)];
    expect(keys("프로젝트들", all)).toContain("프로젝트");
    expect(keys("프로ㅈ", all)).toEqual(["프로젝트"]);
    expect(keys("프로젝터", all)).toContain("프로젝트");
    expect(keys("회", all)).toEqual(["회의"]);
    expect(keys("회의록", all)).toContain("회의");
    expect(keys("회의", all)).toEqual(["회의"]);
  });

  it("matches initials of a hyphenated topic", () => {
    const hit = suggestTopics("ml", [t("machine-learning", 2), t("mail", 1)]);
    expect(hit.map((h) => [h.label, h.kind])).toEqual([["machine-learning", "abbreviation"]]);
  });

  it("does not suggest unrelated topics", () => {
    expect(keys("zebra", [t("project", 1), t("회의", 1)])).toEqual([]);
  });

  it("ranks by match quality, then usage, and honours the limit", () => {
    const all = [t("aaaa", 1), t("aaab", 9), t("aaa", 2)];
    expect(keys("aaa", all)).toEqual(["aaa", "aaab", "aaaa"]);
    expect(suggestTopics("aaa", all)[0]?.kind).toBe("exact");
    expect(suggestTopics("", all, { limit: 1 })).toHaveLength(1);
  });
});

describe("helpers", () => {
  it("editDistance counts code points", () => {
    expect(editDistance("kitten", "sitting")).toBe(3);
    expect(editDistance("", "ab")).toBe(2);
    expect(editDistance("😀a", "😀b")).toBe(1);
  });
  it("topicExists compares by key", () => {
    expect(topicExists(" Design ", [t("design", 1)])).toBe(true);
    expect(topicExists("", [t("design", 1)])).toBe(false);
    expect(topicExists("desig", [t("design", 1)])).toBe(false);
  });
  it("mergeTopicInList replaces in place and drops duplicates", () => {
    expect(mergeTopicInList(["a", "Old", "c"], "old", "New")).toEqual(["a", "New", "c"]);
    expect(mergeTopicInList(["x", "old", "new"], "OLD", "New")).toEqual(["x", "New"]);
    expect(mergeTopicInList(["x"], "old", "new")).toEqual(["x"]);
  });
});
