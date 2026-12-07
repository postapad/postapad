// `VaultReader` over the app's note list (read-only) for the vault harness. Uses the search index the sidebar
// keeps (titles, folded text, `[label]` names) and reads note texts through the storage backend. Notes in the
// trash are invisible; archived notes are included. Every list has a fixed order (score, then modified, then id).
import {
  foldSearch,
  matchesSearchFilters,
  parseSearchQuery,
  splitNoteSource,
  type AbortSignalLike,
  type NoteRecord,
  type VaultLabelCount,
  type VaultNoteInfo,
  type VaultReader,
  type VaultSearchHit,
} from "@postapad/core";
import { normalizeForSearch, type NoteEntry } from "../notes/model";
import { allEntries, getBackend, getSearchLabelNames } from "../notes/store";
import { definedLabelsOf } from "../labels/defined";
import { getLabelDefs } from "../labels/store";

export interface VaultReaderDeps {
  /** Current entries of the note list (any order). */
  entries(): Iterable<NoteEntry>;
  /** Stored texts by id, one entry per id (null = no such note). */
  readMany(ids: readonly string[]): Promise<(NoteRecord | null)[]>;
  /** Folded defined label names (for `due:` / `start:` filters), when known. */
  labelNames?(): ReadonlySet<string> | undefined;
  /** The defined label names as written (the only names `list_labels` / `notes_with_label` may show). */
  definedNames?(): readonly string[];
}

const MAX_SNIPPET = 200;

const byRecent = (a: NoteEntry, b: NoteEntry): number =>
  b.modified - a.modified || (a.id < b.id ? -1 : a.id > b.id ? 1 : 0);

function live(deps: VaultReaderDeps): NoteEntry[] {
  const out: NoteEntry[] = [];
  for (const e of deps.entries()) if (e.trashedAt === null) out.push(e);
  return out;
}

function throwIfAborted(signal: AbortSignalLike): void {
  if (signal.aborted) throw new Error("aborted");
}

/** The first body line that contains one of the terms (folded comparison), trimmed; "" when none does. */
function snippetOf(text: string, terms: readonly string[]): string {
  const lines = splitNoteSource(text).body.split(/\r\n|\r|\n/u);
  for (const t of terms) {
    const line = lines.find((l) => normalizeForSearch(l).includes(t));
    if (line !== undefined) return line.trim().slice(0, MAX_SNIPPET);
  }
  return (lines.find((l) => l.trim() !== "") ?? "").trim().slice(0, MAX_SNIPPET);
}

export function createVaultReader(deps: VaultReaderDeps): VaultReader {
  const search = async (
    query: string,
    limit: number,
    signal: AbortSignalLike,
  ): Promise<VaultSearchHit[]> => {
    const { terms, filters } = parseSearchQuery(query);
    const names = deps.labelNames?.();
    // Score = number of terms found (all terms first; a model's long query still finds partial matches),
    // a title match ranks higher.
    const scored: { e: NoteEntry; score: number }[] = [];
    for (const e of live(deps)) {
      if (filters.length > 0 && !matchesSearchFilters(filters, e, undefined, names)) continue;
      const hay = e.haystack ?? e.titleKey;
      const found = terms.filter((t) => hay.includes(t)).length;
      if (terms.length > 0 && found === 0) continue;
      const inTitle = terms.length > 0 && terms.every((t) => e.titleKey.includes(t));
      scored.push({ e, score: found * 2 + (inTitle ? 1 : 0) });
    }
    scored.sort((a, b) => b.score - a.score || byRecent(a.e, b.e));
    const top = scored.slice(0, limit).map((s) => s.e);
    throwIfAborted(signal);
    const recs = top.length === 0 ? [] : await deps.readMany(top.map((e) => e.id));
    throwIfAborted(signal);
    return top.map((e, i) => {
      const rec = recs[i];
      return { id: e.id, title: e.title, snippet: rec ? snippetOf(rec.text, terms) : "" };
    });
  };

  const readNote = async (id: string, signal: AbortSignalLike) => {
    const key = id.trim().toUpperCase();
    const entry = live(deps).find((e) => e.id.toUpperCase() === key);
    if (!entry) return null;
    const [rec] = await deps.readMany([entry.id]);
    throwIfAborted(signal);
    return rec ? { id: entry.id, title: entry.title, text: rec.text } : null;
  };

  const definedOf = (e: NoteEntry): string[] =>
    definedLabelsOf(e, deps.definedNames?.() ?? []) ?? []; // vault labels only, never a note's local ones

  const listLabels = (signal: AbortSignalLike): Promise<VaultLabelCount[]> => {
    throwIfAborted(signal);
    const counts = new Map<string, number>();
    for (const e of live(deps))
      for (const l of definedOf(e)) counts.set(l, (counts.get(l) ?? 0) + 1);
    const out = [...counts].map(([name, count]) => ({ name, count }));
    out.sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0));
    return Promise.resolve(out);
  };

  const notesWithLabel = (
    label: string,
    limit: number,
    signal: AbortSignalLike,
  ): Promise<VaultNoteInfo[]> => {
    throwIfAborted(signal);
    const name = foldSearch(label.trim());
    const hits = live(deps)
      .filter((e) => definedOf(e).some((l) => foldSearch(l) === name))
      .sort(byRecent)
      .slice(0, limit)
      .map((e) => ({ id: e.id, title: e.title }));
    return Promise.resolve(hits);
  };

  return { search, readNote, listLabels, notesWithLabel };
}

/** The reader over the running app's note store. */
export const createAppVaultReader = (): VaultReader =>
  createVaultReader({
    entries: allEntries,
    readMany: (ids) => getBackend().readMany(ids),
    labelNames: getSearchLabelNames,
    definedNames: () => getLabelDefs().map((d) => d.name),
  });
