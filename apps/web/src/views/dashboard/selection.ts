// Selection store of the dashboard: the ids of the checked notes, in the order they were checked. Session state
// only, never persisted. `shown` mirrors the rows on screen so a range or "select all" works on what the user sees.
import { useEffect, useState } from "preact/hooks";

let selected: readonly string[] = [];
let shown: readonly string[] = [];
let anchor: string | null = null;
const listeners = new Set<() => void>();

function publish(next: readonly string[]): void {
  if (next.length === selected.length && next.every((id, i) => id === selected[i])) return;
  selected = next;
  listeners.forEach((fn) => fn());
}

export const getSelectedIds = (): readonly string[] => selected;
export function subscribeSelection(fn: () => void): () => void {
  listeners.add(fn);
  return () => listeners.delete(fn);
}
export function clearSelection(): void {
  anchor = null;
  publish([]);
}
export const isSelected = (id: string): boolean => selected.includes(id);

/** Re-renders the component on every selection change. */
export function useSelection(): readonly string[] {
  const [, set] = useState(0);
  useEffect(() => subscribeSelection(() => set((n) => n + 1)), []);
  return selected;
}

/** The ids of the rows on screen, in order. Plain assignment (safe during render); `pruneSelection` applies it. */
export function syncShown(ids: readonly string[]): void {
  shown = ids;
}

export const getShownIds = (): readonly string[] => shown;

/** Drops the selected ids that are no longer shown (sort and filter changes keep the ones still shown). */
export function pruneSelection(): void {
  const keep = new Set(shown);
  const next = selected.filter((id) => keep.has(id));
  if (anchor !== null && !keep.has(anchor)) anchor = null;
  publish(next);
}

export function toggleSelected(id: string): void {
  anchor = id;
  publish(selected.includes(id) ? selected.filter((x) => x !== id) : [...selected, id]);
}

/** The ids between `from` and `to` (inclusive, either order) of `ids`; just `to` when `from` is not in the list. */
export function rangeBetween(ids: readonly string[], from: string | null, to: number): string[] {
  const target = ids[to];
  if (target === undefined) return [];
  const a = from === null ? -1 : ids.indexOf(from);
  if (a < 0) return [target];
  return ids.slice(Math.min(a, to), Math.max(a, to) + 1);
}

/** Shift+click or Shift+arrow: selects the range from the anchor row to row `index`, keeping what was selected. */
export function selectRangeTo(index: number): void {
  const range = rangeBetween(shown, anchor, index);
  if (range.length === 0) return;
  const have = new Set(selected);
  publish([...selected, ...range.filter((id) => !have.has(id))]);
  anchor ??= range[0]!;
}

/** Shift+arrow: the selection becomes exactly the range anchor..index (so moving back shrinks it). */
export function replaceWithRange(from: number, to: number): void {
  const anchorId = anchor !== null && shown.includes(anchor) ? anchor : (shown[from] ?? null);
  anchor = anchorId;
  publish(rangeBetween(shown, anchorId, to));
}

export function selectAllShown(): void {
  anchor = shown[0] ?? null;
  publish([...shown]);
}

export type HeaderState = "none" | "some" | "all";
/** Header checkbox state over the current rows. */
export function headerState(ids: readonly string[], sel: readonly string[]): HeaderState {
  if (ids.length === 0) return "none";
  const set = new Set(sel);
  const n = ids.reduce((c, id) => c + (set.has(id) ? 1 : 0), 0);
  return n === 0 ? "none" : n === ids.length ? "all" : "some";
}

export function toggleAllShown(): void {
  if (headerState(shown, selected) === "all") clearSelection();
  else selectAllShown();
}

/** Test hook. */
export function resetSelectionForTests(): void {
  selected = [];
  shown = [];
  anchor = null;
}
