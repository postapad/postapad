import { describe, it } from "vitest";

// Executable outline of the topic index contract (topic-index.ts, docs/STORAGE.md §9).
// Each `todo` becomes a test when `createTopicIndex` is implemented.
describe("topic index", () => {
  it.todo("builds from list() summaries: one entry per topic key with the note count");
  it.todo("compares topics by topicKey: ' Home', 'home' and 'HOME' are one topic");
  it.todo("NFC and NFD spellings of a Korean topic are one topic");
  it.todo("label is the most used spelling; a tie picks the first in code unit order");
  it.todo("label does not depend on the order notes were added");
  it.todo("update replaces a note's topics; a topic with no notes left is dropped");
  it.todo("update with trashedAt set removes the note; remove ignores unknown ids");
  it.todo("ids are compared case-insensitively and returned upper-case");
  it.todo("notesWith returns ascending ids for any spelling of the topic");
  it.todo("topics() is sorted by key in code unit order");
  it.todo("notes without valid topics (missing, invalid frontmatter, wrong type) add nothing");
  it.todo("10k notes: build < 100 ms, update of one note does not rescan the vault");
});
