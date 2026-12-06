// The lists of the "Links" view, built from the backlink index and the note index entries: no note text is read.
// Pure and DOM-free (unit-tested).
import {
  duplicateTitles,
  orphanKeys,
  wantedTargets,
  type BacklinkIndex,
  type WantedTarget,
} from "@postapad/core";

/** What the lists need from a note index entry. */
export interface LinkEntry {
  id: string;
  title: string;
  untitled: boolean;
  group: string;
  trashedAt: number | null;
  archived: boolean;
}

export interface NoteRef {
  id: string;
  title: string;
  untitled: boolean;
  group: string;
  archived: boolean;
}

export interface WantedRow {
  key: string;
  target: string;
  /** Linking notes (distinct, outside the trash), by title. */
  notes: NoteRef[];
}

export interface DuplicateRow {
  key: string;
  /** The shared title as the first note spells it. */
  title: string;
  notes: NoteRef[];
}

export interface LinkLists {
  wanted: WantedRow[];
  orphans: NoteRef[];
  duplicates: DuplicateRow[];
}

const ref = (e: LinkEntry): NoteRef => ({
  id: e.id,
  title: e.title,
  untitled: e.untitled,
  group: e.group,
  archived: e.archived,
});
const byTitle = (a: NoteRef, b: NoteRef): number =>
  a.title.localeCompare(b.title) || (a.id < b.id ? -1 : a.id > b.id ? 1 : 0);

function wantedRow(w: WantedTarget, byId: ReadonlyMap<string, LinkEntry>): WantedRow {
  const seen = new Set<string>();
  const notes: NoteRef[] = [];
  for (const s of w.sources) {
    const e = byId.get(s.source);
    if (!e || seen.has(e.id)) continue;
    seen.add(e.id);
    notes.push(ref(e));
  }
  return { key: w.key, target: w.target, notes: notes.sort(byTitle) };
}

/** Wanted notes, orphans (notes outside the trash with no incoming link; archived ones on request) and duplicate titles. */
export function buildLinkLists(
  entries: Iterable<LinkEntry>,
  index: BacklinkIndex,
  opts: { includeArchived: boolean },
): LinkLists {
  const all = [...entries];
  const byId = new Map(all.map((e) => [e.id, e]));
  const live = all.filter((e) => e.trashedAt === null);
  const wanted = wantedTargets(index).map((w) => wantedRow(w, byId));
  const orphanSet = new Set(
    orphanKeys(
      index,
      live.map((e) => e.id),
    ),
  );
  const orphans = live
    .filter((e) => orphanSet.has(e.id) && (opts.includeArchived || !e.archived))
    .map(ref)
    .sort(byTitle);
  const duplicates = duplicateTitles(
    live.map((e) => ({ key: e.id, title: e.untitled ? "" : e.title, trashed: false })),
  ).map((d) => {
    const notes = d.keys.map((k) => ref(byId.get(k)!)).sort(byTitle);
    return { key: d.key, title: notes[0]?.title ?? d.key, notes };
  });
  return { wanted, orphans, duplicates };
}
