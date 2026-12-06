// Revision loader for the edits column and the "sort by edits" count. TD-06 adds the cache and the queue.
import { EDIT_DAYS, editsPerDay } from "@postapad/core";
import { getBackend } from "../../notes/store";

/** The edits column (and the Edits sort) exist only with revision history on. Placeholder: TD-06. */
export function editsVisible(): boolean {
  return false;
}

/**
 * Edits in the last EDIT_DAYS days of every note in `ids`. Reads one note after the other in the given order
 * (explicit order, I-27) and resolves only when all are counted; a note whose history cannot be read counts 0.
 */
export async function countAllEdits(
  ids: readonly string[],
  onProgress: (done: number, total: number) => void,
): Promise<ReadonlyMap<string, number>> {
  const out = new Map<string, number>();
  const b = getBackend();
  const now = Date.now();
  for (let i = 0; i < ids.length; i++) {
    const id = ids[i]!;
    try {
      const hist = await b.listRevisions(id);
      out.set(
        id,
        editsPerDay(hist.revisions, { now }, EDIT_DAYS).reduce((a, n) => a + n, 0),
      );
    } catch {
      out.set(id, 0);
    }
    onProgress(i + 1, ids.length);
  }
  return out;
}
