// Topic index contract (docs/STORAGE.md §9). Topics are tags written in each note's frontmatter
// (`topics`, FORMAT.md §3.3); the index is derived from storage summaries, never stored, and can be
// rebuilt at any time (it is not part of `StorageBackend`).
// Pure TypeScript: no DOM, Node or Electron APIs.

import { trimWhitespace } from "../format/lines";
import { topicKey } from "../format/parse";
import type { Ulid } from "../format/types";
import type { NoteSummary } from "./types";

/** The part of a summary the index reads. */
export type TopicSource = Pick<NoteSummary, "id" | "trashedAt" | "metadata">;

/** One topic across the vault. */
export interface TopicEntry {
  /** `topicKey` of the topic: trimmed, NFC, case-folded. Stable identity of the topic. */
  readonly key: string;
  /**
   * Spelling to show: the one used by the most indexed notes; on a tie, the first in UTF-16 code unit
   * order. Independent of the order in which notes were added.
   */
  readonly label: string;
  /** Number of indexed notes that have the topic (at least 1; a topic with no note is dropped). */
  readonly count: number;
}

/**
 * In-memory index of topics over the notes outside the trash. Built from `list()` summaries and kept
 * current from storage events by calling `update` with the new summary (or `remove` after `purged`).
 * Archived notes are indexed like any other; filtering them is up to the caller.
 */
export interface TopicIndex {
  /**
   * Adds or replaces the topics of one note. A summary with `trashedAt` set removes the note.
   * Cost is proportional to the note's old and new topics, not to the vault size.
   */
  update(summary: TopicSource): void;
  /** Removes a note (unknown ids are ignored). Ids are compared case-insensitively. */
  remove(id: string): void;
  /** Every topic with at least one note, sorted by `key` in UTF-16 code unit order. */
  topics(): TopicEntry[];
  /** Ids of the notes with `topic` (any spelling; compared by `topicKey`), in ascending id order. */
  notesWith(topic: string): Ulid[];
  /** Number of indexed notes. */
  readonly size: number;
}

/** Signature of the factory the implementation exports as `createTopicIndex`. */
export type CreateTopicIndex = (summaries?: Iterable<TopicSource>) => TopicIndex;

interface TopicState {
  /** Notes using each spelling of the topic. */
  readonly spellings: Map<string, number>;
  readonly ids: Set<string>;
}

/**
 * Topics of one summary as `[key, spelling]`, one per key (the first spelling in the note wins).
 * Malformed input (no metadata, `topics` not a list, entries that are not strings) adds nothing.
 * The spelling is trimmed exactly as `topicKey` trims, so a label always belongs to its key.
 */
function topicsOf(summary: TopicSource): Array<[string, string]> {
  if (summary.trashedAt !== null) return [];
  const seen = new Map<string, string>();
  const metadata: unknown = summary.metadata;
  const list: unknown =
    typeof metadata === "object" && metadata !== null
      ? (metadata as { topics?: unknown }).topics
      : undefined;
  if (!Array.isArray(list)) return [];
  for (const t of list) {
    if (typeof t !== "string") continue;
    const key = topicKey(t);
    if (key !== "" && !seen.has(key)) seen.set(key, trimWhitespace(t));
  }
  return [...seen];
}

function labelOf(state: TopicState): string {
  let best = "";
  let bestCount = 0;
  for (const [spelling, count] of state.spellings) {
    if (count > bestCount || (count === bestCount && spelling < best)) {
      best = spelling;
      bestCount = count;
    }
  }
  return best;
}

/** Creates a topic index, optionally filled from `summaries` (e.g. the result of `list()`). */
export const createTopicIndex: CreateTopicIndex = (summaries) => {
  const byTopic = new Map<string, TopicState>();
  /** Each indexed note's topics, to remove them again without a scan. */
  const byNote = new Map<string, Array<[string, string]>>();

  const remove = (id: string): void => {
    const key = id.toUpperCase();
    const old = byNote.get(key);
    if (!old) return;
    byNote.delete(key);
    for (const [topic, spelling] of old) {
      const state = byTopic.get(topic);
      if (!state) continue;
      state.ids.delete(key);
      const n = (state.spellings.get(spelling) ?? 0) - 1;
      if (n > 0) state.spellings.set(spelling, n);
      else state.spellings.delete(spelling);
      if (state.ids.size === 0) byTopic.delete(topic);
    }
  };

  const update = (summary: TopicSource): void => {
    remove(summary.id);
    const topics = topicsOf(summary);
    if (topics.length === 0) return;
    const id = summary.id.toUpperCase();
    byNote.set(id, topics);
    for (const [topic, spelling] of topics) {
      let state = byTopic.get(topic);
      if (!state) {
        state = { spellings: new Map(), ids: new Set() };
        byTopic.set(topic, state);
      }
      state.ids.add(id);
      state.spellings.set(spelling, (state.spellings.get(spelling) ?? 0) + 1);
    }
  };

  const indexed = new Set<string>();
  const index: TopicIndex = {
    update(summary) {
      indexed.add(summary.id.toUpperCase());
      if (summary.trashedAt !== null) indexed.delete(summary.id.toUpperCase());
      update(summary);
    },
    remove(id) {
      indexed.delete(id.toUpperCase());
      remove(id);
    },
    topics() {
      return [...byTopic]
        .map(([key, state]) => ({ key, label: labelOf(state), count: state.ids.size }))
        .sort((a, b) => (a.key < b.key ? -1 : a.key > b.key ? 1 : 0));
    },
    notesWith(topic) {
      const state = byTopic.get(topicKey(topic));
      if (!state) return [];
      return ([...state.ids] as Ulid[]).sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));
    },
    get size() {
      return indexed.size;
    },
  };
  if (summaries) for (const s of summaries) index.update(s);
  return index;
};
