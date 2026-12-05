import { sortEntries, type NoteEntry } from "../notes/model";
import type { Positions } from "./layout";

/** Notes that are on the board and in the notes list (not trashed, not archived), in a stable order. */
export function boardEntries(entries: readonly NoteEntry[], onBoard: Positions): NoteEntry[] {
  return sortEntries(
    entries.filter((e) => e.id in onBoard && e.trashedAt === null && !e.archived),
    "created",
  );
}
