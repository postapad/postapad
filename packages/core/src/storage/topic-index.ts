// Topic index contract (docs/STORAGE.md §9). Topics are tags written in each note's frontmatter
// (`topics`, FORMAT.md §3.3); the index is derived from storage summaries, never stored, and can be
// rebuilt at any time (it is not part of `StorageBackend`). Types only until the implementation lands.
// Pure TypeScript: no DOM, Node or Electron APIs.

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
