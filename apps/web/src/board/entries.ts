import { sortEntries, type NoteEntry } from "../notes/model";

/** Pinned notes that are in the notes list (not trashed, not archived), in a stable order. */
export function boardEntries(entries: readonly NoteEntry[]): NoteEntry[] {
  return sortEntries(
    entries.filter((e) => e.pinned && e.trashedAt === null && !e.archived),
    "created",
  );
}
