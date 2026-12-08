// Revision authors in the history dialog: who is in the list, the colour each one gets, the author filter and the
// author line of a diff. DOM-free and free of t(): labels for nameless authors are chosen by the dialog.
// Colours are the live-presence author slots (editor/collab/authors.ts, styles/tokens-author.css), so a person has
// the same colour in a live note and in its history.
import type { RevisionAuthor, RevisionInfo } from "@postapad/core";
import { AUTHOR_COUNT, authorSlot } from "../editor/collab/authors";

/** One distinct author of a note's history. */
export interface HistoryAuthor {
  /** Identity in this dialog: the device id, or (no device id) the kind and the name. */
  readonly key: string;
  readonly kind: RevisionAuthor["kind"];
  readonly deviceId: string | null;
  /** The name at the newest revision that records this author (names are snapshots; the newest one wins). */
  readonly name: string;
  /** Colour slot 1..AUTHOR_COUNT, or null for an author without a device id (shown without a colour). */
  readonly slot: number | null;
  /** How many revisions record this author. */
  readonly count: number;
}

/** The identity of an author within one history. Two revisions by the same device share it, whatever its name. */
export function authorKey(a: RevisionAuthor): string {
  return a.deviceId !== null ? `${a.kind}:${a.deviceId}` : `${a.kind}::${a.name}`;
}

/**
 * The distinct authors of `revisions` (newest first, as listRevisions gives them), in the order they first
 * appear from the newest. Colours: each device keeps its own slot (the one live presence gives it) unless an author
 * who appears earlier in the history already has it; then it takes the next free slot, like a session participant
 * joining later. Assigning in order of first appearance from the oldest keeps colours stable as new revisions come.
 */
export function historyAuthors(revisions: readonly RevisionInfo[]): HistoryAuthor[] {
  const byKey = new Map<string, { author: RevisionAuthor; count: number }>();
  const order: string[] = [];
  for (const r of revisions) {
    const seen = new Set<string>();
    for (const a of r.authors ?? []) {
      const key = authorKey(a);
      if (seen.has(key)) continue; // a writer listed twice in one revision counts once
      seen.add(key);
      const known = byKey.get(key);
      if (known) known.count++;
      else {
        byKey.set(key, { author: a, count: 1 });
        order.push(key);
      }
    }
  }
  // Slots in order of first appearance from the oldest revision.
  const slots = new Map<string, number>();
  const taken = new Set<number>();
  for (const key of [...order].reverse()) {
    const a = byKey.get(key)!.author;
    if (a.deviceId === null) continue;
    const slot = nextSlot(authorSlot(a.deviceId), taken);
    slots.set(key, slot);
    taken.add(slot);
  }
  return order.map((key) => {
    const { author, count } = byKey.get(key)!;
    return {
      key,
      kind: author.kind,
      deviceId: author.deviceId,
      name: author.name,
      slot: slots.get(key) ?? null,
      count,
    };
  });
}

/** `first`, or the next slot after it that is not taken; `first` again when every slot is taken. */
function nextSlot(first: number, taken: ReadonlySet<number>): number {
  for (let i = 0; i < AUTHOR_COUNT; i++) {
    const slot = ((first - 1 + i) % AUTHOR_COUNT) + 1;
    if (!taken.has(slot)) return slot;
  }
  return first;
}

/** The authors recorded on one revision, as `HistoryAuthor`s of the dialog (one per identity, in stored order). */
export function revisionAuthors(
  r: RevisionInfo,
  all: ReadonlyMap<string, HistoryAuthor>,
): HistoryAuthor[] {
  const out: HistoryAuthor[] = [];
  for (const a of r.authors ?? []) {
    const h = all.get(authorKey(a));
    if (h && !out.includes(h)) out.push(h);
  }
  return out;
}

/** Whether `r` records the author `key`. A revision without authors (unknown) never matches. */
export function hasAuthor(r: RevisionInfo, key: string): boolean {
  return (r.authors ?? []).some((a) => authorKey(a) === key);
}

/** The revisions the list shows for an author filter (`null`: all of them). */
export function filterRevisions(
  revisions: readonly RevisionInfo[],
  key: string | null,
): readonly RevisionInfo[] {
  return key === null ? revisions : revisions.filter((r) => hasAuthor(r, key));
}

/** Who made the changes a diff shows, as far as the revisions record it. */
export interface DiffAuthors {
  readonly authors: readonly HistoryAuthor[];
  /** Some of the changes have no recorded author (a revision without authors, or edits not saved in one yet). */
  readonly partial: boolean;
}

/**
 * The authors of the changes in the diff of revision `index` of `revisions` (newest first).
 * - `previous` (that revision against the one before it): the authors recorded on that revision.
 * - `current` (that revision against the note now): the authors of every newer revision. Edits after the newest
 *   revision are not recorded anywhere, so `currentMatchesNewest` false makes the result partial.
 * Null when there is nothing to say: no recorded author at all.
 */
export function diffAuthors(
  revisions: readonly RevisionInfo[],
  index: number,
  compare: "current" | "previous",
  all: ReadonlyMap<string, HistoryAuthor>,
  currentMatchesNewest: boolean,
): DiffAuthors | null {
  const chosen = revisions[index];
  if (!chosen) return null;
  const sources = compare === "previous" ? [chosen] : revisions.slice(0, index);
  const authors: HistoryAuthor[] = [];
  let partial = compare === "current" && !currentMatchesNewest;
  // Oldest first, so the line reads in the order people worked.
  for (const r of [...sources].reverse()) {
    const own = revisionAuthors(r, all);
    if (own.length === 0) partial = true;
    for (const h of own) if (!authors.includes(h)) authors.push(h);
  }
  return authors.length === 0 ? null : { authors, partial };
}
