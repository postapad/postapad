// Conflict-safe write-back for the roll-up views: re-read, plan, save with the rev that was read.
// One retry after a conflict; never overwrites a note that changed underneath.
import { MetadataEditError, isStorageError } from "@postapad/core";

export type WriteResult = "ok" | "stale" | "conflict" | "read-only" | "failed";

export interface WriteDeps {
  /** Saves what an open editor still holds before the note is read (optional: the roll-up views pass it). */
  flush?(id: string): Promise<void>;
  getText(id: string): Promise<{ text: string; rev: string }>;
  saveText(id: string, text: string, expectedRev: string): Promise<string>;
}

/** `plan` returns the new text or null (target changed or nothing to do -> "stale"). */
export async function writeBack(
  deps: WriteDeps,
  id: string,
  plan: (text: string) => string | null,
): Promise<WriteResult> {
  for (let attempt = 0; attempt < 2; attempt++) {
    try {
      await deps.flush?.(id);
      const { text, rev } = await deps.getText(id);
      const next = plan(text);
      if (next === null) return "stale";
      await deps.saveText(id, next, rev);
      return "ok";
    } catch (err) {
      if (err instanceof MetadataEditError) return "read-only";
      if (isStorageError(err, "conflict")) continue;
      if (isStorageError(err, "not-found")) return "stale";
      if (isStorageError(err, "read-only") || isStorageError(err, "unavailable"))
        return "read-only";
      return "failed";
    }
  }
  return "conflict";
}
