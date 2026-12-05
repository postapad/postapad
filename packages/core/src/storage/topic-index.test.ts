import { describe, expect, it } from "vitest";
import { topicKey } from "../format/parse";
import { createTopicIndex, type TopicSource } from "./topic-index";

let seq = 0;
function note(topics: unknown, extra: Partial<TopicSource> = {}, id?: string): TopicSource {
  seq += 1;
  return {
    id: (id ?? `01J0000000000000000000${String(seq).padStart(4, "0")}`) as TopicSource["id"],
    trashedAt: null,
    metadata: (topics === undefined ? {} : { topics }) as TopicSource["metadata"],
    ...extra,
  };
}

describe("topic index", () => {
  it("builds from list() summaries: one entry per topic key with the note count", () => {
    const ix = createTopicIndex([note(["a", "b"]), note(["a"]), note(["c"])]);
    expect(ix.topics()).toEqual([
      { key: "a", label: "a", count: 2 },
      { key: "b", label: "b", count: 1 },
      { key: "c", label: "c", count: 1 },
    ]);
    expect(ix.size).toBe(3);
  });

  it("compares topics by topicKey: ' Home', 'home' and 'HOME' are one topic", () => {
    const ix = createTopicIndex([note([" Home"]), note(["home"]), note(["HOME"])]);
    expect(ix.topics()).toHaveLength(1);
    expect(ix.topics()[0]).toMatchObject({ key: "home", count: 3 });
  });

  it("NFC and NFD spellings of a Korean topic are one topic", () => {
    const nfc = "한글".normalize("NFC");
    const nfd = "한글".normalize("NFD");
    const ix = createTopicIndex([note([nfc]), note([nfd])]);
    expect(ix.topics()).toHaveLength(1);
    expect(ix.topics()[0]!.count).toBe(2);
    expect(ix.notesWith(nfd)).toHaveLength(2);
  });

  it("label is the most used spelling; a tie picks the first in code unit order", () => {
    const ix = createTopicIndex([note(["Work"]), note(["work"]), note(["work"])]);
    expect(ix.topics()[0]!.label).toBe("work");
    const tie = createTopicIndex([note(["work"]), note(["Work"])]);
    expect(tie.topics()[0]!.label).toBe("Work");
  });

  it("label does not depend on the order notes were added", () => {
    const notes = [note(["b"]), note(["B"]), note(["B"]), note(["b"]), note(["B"])];
    const fwd = createTopicIndex(notes).topics();
    const rev = createTopicIndex([...notes].reverse()).topics();
    expect(fwd).toEqual(rev);
    expect(fwd[0]!.label).toBe("B");
  });

  it("update replaces a note's topics; a topic with no notes left is dropped", () => {
    const n = note(["a", "b"]);
    const ix = createTopicIndex([n]);
    ix.update({ ...n, metadata: { topics: ["b", "c"] } });
    expect(ix.topics().map((t) => t.key)).toEqual(["b", "c"]);
    expect(ix.notesWith("a")).toEqual([]);
    expect(ix.size).toBe(1);
  });

  it("update with trashedAt set removes the note; remove ignores unknown ids", () => {
    const n = note(["a"]);
    const ix = createTopicIndex([n]);
    ix.update({ ...n, trashedAt: 5 });
    expect(ix.topics()).toEqual([]);
    expect(ix.size).toBe(0);
    ix.remove("01J00000000000000000000000");
    const m = note(["a"]);
    ix.update(m);
    ix.remove(m.id);
    expect(ix.size).toBe(0);
  });

  it("ids are compared case-insensitively and returned upper-case", () => {
    const ix = createTopicIndex();
    ix.update(note(["a"], {}, "01j0000000000000000000000a"));
    ix.update(note(["a"], {}, "01J0000000000000000000000A"));
    expect(ix.size).toBe(1);
    expect(ix.notesWith("a")).toEqual(["01J0000000000000000000000A"]);
    ix.remove("01j0000000000000000000000a");
    expect(ix.size).toBe(0);
  });

  it("notesWith returns ascending ids for any spelling of the topic", () => {
    const hi = note(["Idea"], {}, "01J0000000000000000000000Z");
    const lo = note(["idea"], {}, "01J00000000000000000000001");
    const ix = createTopicIndex([hi, lo]);
    expect(ix.notesWith(" IDEA ")).toEqual([lo.id, hi.id]);
    expect(ix.notesWith("other")).toEqual([]);
  });

  it("topics() is sorted by key in code unit order", () => {
    const ix = createTopicIndex([note(["b", "a", "Z", "가", "é"])]);
    expect(ix.topics().map((t) => t.key)).toEqual(["a", "b", "z", "é", "가"]);
  });

  it("notes without valid topics (missing, invalid frontmatter, wrong type) add nothing", () => {
    const ix = createTopicIndex([note(undefined), note("work"), note([1, 2]), note([])]);
    expect(ix.topics()).toEqual([]);
    expect(ix.size).toBe(4);
  });

  it("a summary without metadata or with a non-object metadata adds nothing", () => {
    const bad = [
      { ...note(["a"]), metadata: undefined },
      { ...note(["a"]), metadata: null },
      { ...note(["a"]), metadata: "topics" },
    ] as unknown as TopicSource[];
    const ix = createTopicIndex(bad);
    expect(ix.topics()).toEqual([]);
    expect(ix.size).toBe(3);
  });

  it("the label is trimmed like the key, so a U+FEFF-prefixed topic never shows as another topic", () => {
    const ix = createTopicIndex([note(["﻿work"]), note(["work"])]);
    const topics = ix.topics();
    expect(topics).toHaveLength(2);
    for (const t of topics) expect(topicKey(t.label)).toBe(t.key);
  });

  it("archived notes are counted", () => {
    const ix = createTopicIndex([{ ...note(["a"]), metadata: { topics: ["a"], archived: true } }]);
    expect(ix.topics()[0]!.count).toBe(1);
  });

  it("10k notes: build is fast and an update of one note does not rescan the vault", () => {
    const all: TopicSource[] = [];
    for (let i = 0; i < 10000; i++) {
      all.push(note([`t${i % 50}`, `u${i % 7}`], {}, `01J${String(i).padStart(23, "0")}`));
    }
    const t0 = performance.now();
    const ix = createTopicIndex(all);
    expect(performance.now() - t0).toBeLessThan(1000);
    expect(ix.size).toBe(10000);
    const t1 = performance.now();
    for (let i = 0; i < 1000; i++) ix.update({ ...all[i]!, metadata: { topics: ["x"] } });
    expect(performance.now() - t1).toBeLessThan(500);
    expect(ix.notesWith("x")).toHaveLength(1000);
  });
});
