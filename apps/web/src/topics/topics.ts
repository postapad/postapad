// Topics in use across the notes: the list the suggestions and the sidebar chips read, and the merge of one
// topic into another (every affected note is rewritten through patchMetadata, which keeps all other bytes).
import {
  createTopicIndex,
  mergeTopicInList,
  parseNote,
  topicKey,
  type TopicEntry,
  type Ulid,
} from "@postapad/core";
import { allEntries, getNotesState, patchMetadata, readNote, runBulk } from "../notes/store";
import type { NoteEntry } from "../notes/model";

let cache: { key: string; list: TopicEntry[] } | null = null;

/**
 * Every topic of the notes outside the trash with its use count, most used first (ties by key).
 * `excludeId` leaves one note out, e.g. the one being edited, so its own topics are not suggested to itself.
 */
export function topicsInUse(excludeId?: string): TopicEntry[] {
  const key = `${getNotesState().revision}:${excludeId ?? ""}`;
  if (cache?.key === key) return cache.list;
  const index = createTopicIndex();
  for (const e of allEntries()) {
    if (e.id === excludeId) continue;
    index.update({
      id: e.id as Ulid,
      trashedAt: e.trashedAt,
      metadata: { topics: [...e.topicLabels] },
    });
  }
  const list = index
    .topics()
    .sort((a, b) => b.count - a.count || (a.key < b.key ? -1 : a.key > b.key ? 1 : 0));
  cache = { key, list };
  return list;
}

/** The notes (outside the trash) that have `topic`, in list order of the store. */
export function notesWithTopic(topic: string): NoteEntry[] {
  const k = topicKey(topic);
  return allEntries().filter((e) => e.trashedAt === null && e.topics.includes(k));
}

export interface MergeResult {
  /** Notes rewritten. */
  merged: number;
  /** Notes that could not be rewritten (read-only, newer version, changed meanwhile); left as they were. */
  failed: string[];
  /**
   * Puts the merged notes back to their previous topics. A note whose topics were changed again since the merge
   * is left alone. Resolves to the number of notes restored.
   */
  undo: () => Promise<number>;
}

/**
 * Renames topic `from` to `to` in every note that has it (a note that has both just loses `from`). Each note
 * is read fresh and saved with patchMetadata; one that cannot be saved is reported and left unchanged.
 */
export async function mergeTopics(from: string, to: string): Promise<MergeResult> {
  const changes: { id: string; before: string[]; after: string[] }[] = [];
  const result: MergeResult = {
    merged: 0,
    failed: [],
    undo: async () => {
      let restored = 0;
      await runBulk(async () => {
        for (const c of changes) {
          try {
            const rec = await readNote(c.id);
            if (!rec) continue;
            const now = parseNote(rec.text).metadata.known.topics ?? [];
            if (now.length !== c.after.length || now.some((x, i) => x !== c.after[i])) continue;
            await patchMetadata(c.id, { topics: c.before });
            restored++;
          } catch (err) {
            console.warn("topic merge undo: a note was not written", err);
          }
        }
      });
      return restored;
    },
  };
  const fromKey = topicKey(from);
  if (fromKey === "" || topicKey(to) === "" || fromKey === topicKey(to)) return result;
  const ids = notesWithTopic(from).map((e) => e.id);
  await runBulk(async () => {
    for (const id of ids) {
      try {
        const rec = await readNote(id);
        if (!rec) continue;
        const topics = parseNote(rec.text).metadata.known.topics ?? [];
        if (!topics.some((t) => topicKey(t) === fromKey)) continue;
        const after = mergeTopicInList(topics, from, to);
        await patchMetadata(id, { topics: after });
        changes.push({ id, before: [...topics], after });
        result.merged++;
      } catch (err) {
        console.warn("topic merge: a note was not written", err);
        result.failed.push(id);
      }
    }
  });
  return result;
}
