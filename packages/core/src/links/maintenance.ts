// Link maintenance (docs/FORMAT.md §6.3.5): the lists behind the "Links" view. Pure functions over the backlink
// index; nothing here reads note text or writes anything.

import { topicKey } from "../format/parse";
import type { Backlink, BacklinkIndex } from "./types";

const byUnits = (a: string, b: string): number => (a < b ? -1 : a > b ? 1 : 0);

/** A title that links point at but no note has. */
export interface WantedTarget {
  /** Comparison key of the title (trim, NFC, case folding). */
  readonly key: string;
  /** The spelling used most often by the links; ties go to the one that sorts first by UTF-16 units. */
  readonly target: string;
  /** Every link to it (notes outside the trash), ordered by source key, then offset. */
  readonly sources: readonly Backlink[];
  /** Number of distinct notes that link to it. */
  readonly notes: number;
}

/** Missing title targets grouped by title key, most linked first, then by key. Ids and trashed notes are not listed. */
export function wantedTargets(index: BacklinkIndex): WantedTarget[] {
  const groups = new Map<string, { spellings: Map<string, number>; sources: Backlink[] }>();
  for (const b of index.broken()) {
    if (b.state !== "missing" || b.link.target.kind !== "title") continue;
    const title = b.link.target.title;
    const key = topicKey(title);
    if (key === "") continue;
    let g = groups.get(key);
    if (!g) groups.set(key, (g = { spellings: new Map(), sources: [] }));
    g.spellings.set(title, (g.spellings.get(title) ?? 0) + 1);
    g.sources.push(b);
  }
  const out: WantedTarget[] = [];
  for (const [key, g] of groups) {
    let target = "";
    let best = 0;
    for (const [spelling, n] of g.spellings) {
      if (n > best || (n === best && byUnits(spelling, target) < 0)) {
        target = spelling;
        best = n;
      }
    }
    out.push({
      key,
      target,
      sources: g.sources,
      notes: new Set(g.sources.map((s) => s.source)).size,
    });
  }
  return out.sort((a, b) => b.notes - a.notes || byUnits(a.key, b.key));
}

/**
 * The notes among `keys` that nothing links to: no link or embed from another note outside the trash reaches them.
 * A note whose title (or id) is shared by several notes counts as linked when a link or note embed to it is ambiguous. Callers pass
 * the notes outside the trash. Order of `keys` is kept.
 */
export function orphanKeys(index: BacklinkIndex, keys: Iterable<string>): string[] {
  const reached = new Set<string>();
  for (const b of index.broken(true)) {
    if (b.state !== "ambiguous") continue;
    for (const k of index.resolve(b.link.target).keys) reached.add(k);
  }
  const out: string[] = [];
  for (const k of keys) if (!reached.has(k) && index.backlinks(k).length === 0) out.push(k);
  return out;
}

/** What `duplicateTitles` needs of a note. */
export interface TitledNote {
  readonly key: string;
  /** Display title; empty for an untitled note. */
  readonly title: string;
  readonly trashed: boolean;
}

/** Notes sharing a title (so title links to it are ambiguous). */
export interface DuplicateTitle {
  readonly key: string;
  /** Note keys, sorted by UTF-16 units (the order `resolve` reports). */
  readonly keys: readonly string[];
}

/** Title keys shared by two or more notes outside the trash, ordered by title key. Untitled notes never clash. */
export function duplicateTitles(notes: Iterable<TitledNote>): DuplicateTitle[] {
  const byTitle = new Map<string, string[]>();
  for (const n of notes) {
    if (n.trashed) continue;
    const key = topicKey(n.title);
    if (key === "") continue;
    const list = byTitle.get(key);
    if (list) list.push(n.key);
    else byTitle.set(key, [n.key]);
  }
  const out: DuplicateTitle[] = [];
  for (const [key, keys] of byTitle)
    if (keys.length >= 2) out.push({ key, keys: keys.sort(byUnits) });
  return out.sort((a, b) => byUnits(a.key, b.key));
}
