// Which notes a link can point at, for autocomplete and the note picker. Pure: ranks what it is given.
import type { LinkChoice } from "./link-edit";

/** What ranking needs from a note index entry. */
export interface CandidateEntry {
  id: string;
  title: string;
  untitled: boolean;
  /** Title in search form (NFC, case folded). */
  titleKey: string;
  modified: number;
  trashedAt: number | null;
}

export const normalizeQuery = (s: string): string => s.normalize("NFC").trim().toLowerCase();

/**
 * Notes outside the Trash whose title holds `query` (a blank query lists every note), titles that start with it
 * first, then the most recently changed. `except` is left out (the note being edited).
 */
export function rankCandidates(
  entries: Iterable<CandidateEntry>,
  query: string,
  limit: number,
  untitledLabel: string,
  except?: string | null,
): LinkChoice[] {
  const q = normalizeQuery(query);
  const hits: Array<{ e: CandidateEntry; starts: boolean }> = [];
  for (const e of entries) {
    if (e.trashedAt !== null || e.id === except) continue;
    const at = q === "" ? 0 : e.titleKey.indexOf(q);
    if (at < 0) continue;
    hits.push({ e, starts: at === 0 });
  }
  hits.sort(
    (a, b) =>
      Number(b.starts) - Number(a.starts) ||
      b.e.modified - a.e.modified ||
      (a.e.id < b.e.id ? -1 : a.e.id > b.e.id ? 1 : 0),
  );
  return hits.slice(0, limit).map(({ e }) => ({
    id: e.id,
    label: e.untitled ? untitledLabel : e.title,
    title: e.untitled ? null : e.title,
  }));
}
