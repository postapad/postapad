// The trail of notes followed through note links (the breadcrumb above the editor): opening a link from note A to
// note B remembers A, so the user can go back. The trail lives in memory only and belongs to the open note: opening a
// note any other way (the sidebar, search, the board, a new note) clears it.
//
// Order is explicit: a link or a crumb only *proposes* the next trail; it is applied when the store reports
// that very note as selected. A note selected in the meantime by another route drops the proposal.
import { selectedId, subscribeNotes } from "../notes";

interface Pending {
  to: string;
  trail: string[];
}

/** The notes left behind, oldest first; the open note is not part of it. */
let trail: readonly string[] = [];
/** The note the trail leads to (the open note while the trail is shown). */
let current: string | null = null;
let pending: Pending | null = null;
let started = false;
const listeners = new Set<() => void>();
const emit = () => listeners.forEach((fn) => fn());

function onNotes(): void {
  const id = selectedId();
  if (pending?.to === id) {
    trail = pending.trail;
    current = id;
    pending = null;
    emit();
    return;
  }
  if (id === current) return;
  // Another note was opened some other way: the trail no longer leads here.
  pending = null;
  current = id;
  if (trail.length > 0) {
    trail = [];
    emit();
  }
}

function start(): void {
  if (started) return;
  started = true;
  current = selectedId();
  subscribeNotes(onNotes);
}

export function subscribeTrail(fn: () => void): () => void {
  start();
  listeners.add(fn);
  return () => listeners.delete(fn);
}

/** The notes behind the open note, oldest first (empty when it was not reached through a link). */
export function linkTrail(): readonly string[] {
  start();
  return current === selectedId() ? trail : [];
}

/** The trail after following a link from `from` to `to`: a note already on it cuts the trail back (no loops). */
export function trailAfterFollow(prev: readonly string[], from: string, to: string): string[] {
  const next = [...prev, from];
  const at = next.indexOf(to);
  return at >= 0 ? next.slice(0, at) : next;
}

/** A link from the open note is about to open `to`. Call before opening it. */
export function followingLink(to: string): void {
  start();
  const from = selectedId();
  if (from === null || from === to) return;
  pending = { to, trail: trailAfterFollow(linkTrail(), from, to) };
}

/** The crumb at `index` of the trail is about to be opened: the trail ends before it. Returns its note id. */
export function goingBack(index: number): string | undefined {
  start();
  const t = linkTrail();
  const to = t[index];
  if (to === undefined) return undefined;
  pending = { to, trail: t.slice(0, index) };
  return to;
}

/** A note on the trail can no longer be opened (deleted): leave it out. */
export function dropFromTrail(id: string): void {
  if (!trail.includes(id)) return;
  trail = trail.filter((x) => x !== id);
  if (pending?.to === id) pending = null;
  emit();
}

/** Tests only: forget everything. */
export function resetTrailForTest(): void {
  trail = [];
  current = selectedId();
  pending = null;
  emit();
}
