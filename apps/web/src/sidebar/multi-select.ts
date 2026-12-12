// Notes picked with Ctrl/Cmd+click or Shift+click in the sidebar (a view state of this window; nothing is saved).
// The selection is a set of note ids; "Move to group..." and a drag act on all of them at once.
import { useEffect, useState } from "preact/hooks";
import { NOTE_MIME } from "./note-drag";

/** A drag of several notes carries their ids (JSON array) under this type, next to the one id in NOTE_MIME. */
export const NOTES_MIME = "application/x-postapad-notes";

let picked = new Set<string>();
let anchor: string | null = null;
const listeners = new Set<() => void>();
const norm = (id: string): string => id.toUpperCase();
const notify = (): void => listeners.forEach((fn) => fn());

export const pickedIds = (): ReadonlySet<string> => picked;
export const isPicked = (id: string): boolean => picked.has(norm(id));
export const pickedCount = (): number => picked.size;
export function subscribePicked(fn: () => void): () => void {
  listeners.add(fn);
  return () => void listeners.delete(fn);
}
/** Re-renders the caller when the selection changes. */
export function usePicked(): ReadonlySet<string> {
  const [, bump] = useState(0);
  useEffect(() => subscribePicked(() => bump((n) => n + 1)), []);
  return picked;
}

export function clearPicked(): void {
  if (picked.size === 0 && anchor === null) return;
  picked = new Set();
  anchor = null;
  notify();
}
export function togglePicked(id: string): void {
  const next = new Set(picked);
  const k = norm(id);
  if (!next.delete(k)) next.add(k);
  picked = next;
  anchor = id;
  notify();
}
/** Picks every note between the anchor (the last one picked, or `from`) and `id`, in the order of `order`. */
export function pickRange(order: readonly string[], id: string, from?: string | null): void {
  const start = anchor ?? from ?? id;
  const a = order.findIndex((x) => norm(x) === norm(start));
  const b = order.findIndex((x) => norm(x) === norm(id));
  if (b < 0) return;
  const [lo, hi] = a < 0 ? [b, b] : [Math.min(a, b), Math.max(a, b)];
  const next = new Set<string>();
  for (let i = lo; i <= hi; i++) next.add(norm(order[i]!));
  picked = next;
  anchor ??= start;
  notify();
}

/**
 * Handles a click with Ctrl/Cmd or Shift held. Returns true when it was one (the note is not opened); any other
 * click drops the selection.
 */
export function pickByClick(
  e: { ctrlKey: boolean; metaKey: boolean; shiftKey: boolean },
  id: string,
  order: readonly string[],
  open: string | null,
): boolean {
  if (e.shiftKey) {
    pickRange(order, id, open);
    return true;
  }
  if (e.ctrlKey || e.metaKey) {
    if (picked.size === 0 && open !== null && norm(open) !== norm(id)) togglePicked(open);
    togglePicked(id);
    return true;
  }
  clearPicked();
  return false;
}

/**
 * Ctrl/Cmd+Space on the focused row: picks or unpicks it (the open note joins the selection first, as with a click).
 */
export function pickToggleByKey(id: string, open: string | null): void {
  if (picked.size === 0 && open !== null && norm(open) !== norm(id)) togglePicked(open);
  togglePicked(id);
}

/**
 * Shift+ArrowUp/Down: the selection grows (or shrinks back) from its anchor to `to`, the row the focus moves to. With
 * nothing picked yet the anchor is the row the key was pressed on (`from`).
 */
export function pickExtendByKey(order: readonly string[], from: string, to: string): void {
  pickRange(order, to, from);
}

/** The notes a drag of `id` carries: the whole selection when `id` is in it, else just `id`. */
export function startDrag(e: DragEvent, id: string): void {
  if (!e.dataTransfer) return;
  e.dataTransfer.setData(NOTE_MIME, id);
  if (isPicked(id) && picked.size > 1) {
    e.dataTransfer.setData(NOTES_MIME, JSON.stringify([...picked]));
  } else clearPicked();
  e.dataTransfer.effectAllowed = "linkMove";
}
/** The note ids in a drop (one, or the whole dragged selection). */
export function droppedIds(e: DragEvent): string[] {
  const many = e.dataTransfer?.getData(NOTES_MIME);
  if (many) {
    try {
      const ids: unknown = JSON.parse(many);
      if (Array.isArray(ids)) return ids.filter((x): x is string => typeof x === "string");
    } catch {
      /* fall back to the single id */
    }
  }
  const one = e.dataTransfer?.getData(NOTE_MIME);
  return one ? [one] : [];
}
