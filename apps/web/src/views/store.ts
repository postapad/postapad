// State of the cross-note views: which view is open, and an incremental index of labels/checkboxes per note.
// The index is built only while a view is open; it follows the notes store (subscribeNotes) and re-scans a note
// only when its rev (or the defined label set) changed.
import { optionalGlobal } from "../optional-env";
import { StorageError } from "@postapad/core";
import { getLabelDefs, subscribeLabels } from "../labels/store";
import { allEntries, flushPending, getText, saveText, subscribeNotes } from "../notes/store";
import { sortEntries } from "../notes/model";
import { scanNote, type ResolveOrder, type ScannedNote } from "./aggregate";
import { names } from "../profiles/active";

export type ViewKind =
  | "labels"
  | "checkboxes"
  | "graph"
  | "split"
  | "attachments"
  | "calendar"
  | "due"
  | "recent"
  | "links";

/** The views that read labels, checkboxes and dates from every note. */
const usesRollup = (k: ViewKind | null): boolean =>
  k === "labels" || k === "checkboxes" || k === "calendar" || k === "due";

let open: ViewKind | null = null;
const viewListeners = new Set<() => void>();
export const getOpenView = (): ViewKind | null => open;
export function subscribeViews(fn: () => void): () => void {
  viewListeners.add(fn);
  return () => viewListeners.delete(fn);
}
export function openView(kind: ViewKind | null): void {
  if (open === kind) return;
  open = kind;
  if (usesRollup(kind)) startRollup();
  else stopRollup();
  viewListeners.forEach((fn) => fn());
}
export const closeViews = (): void => openView(null);

// "Hide resolved" is remembered on this device (prefixed localStorage key), not in the settings file.
const HIDE_KEY = names().viewsHideResolved;
let hideResolved = ((): boolean => {
  try {
    return optionalGlobal.localStorage?.getItem(HIDE_KEY) === "1";
  } catch {
    return false;
  }
})();
const hideListeners = new Set<() => void>();
export const getHideResolved = (): boolean => hideResolved;
export function subscribeHideResolved(fn: () => void): () => void {
  hideListeners.add(fn);
  return () => hideListeners.delete(fn);
}
export function setHideResolved(on: boolean): void {
  if (on === hideResolved) return;
  hideResolved = on;
  try {
    optionalGlobal.localStorage?.setItem(HIDE_KEY, on ? "1" : "0");
  } catch {
    // storage unavailable: the choice lasts until reload
  }
  hideListeners.forEach((fn) => fn());
}

// The order of the resolved lists (newest first by default) is remembered on this device too.
const ORDER_KEY = names().viewsResolvedOrder;
let resolvedOrder: ResolveOrder = ((): ResolveOrder => {
  try {
    return optionalGlobal.localStorage?.getItem(ORDER_KEY) === "oldest" ? "oldest" : "newest";
  } catch {
    return "newest";
  }
})();
export const getResolvedOrder = (): ResolveOrder => resolvedOrder;
export function setResolvedOrder(order: ResolveOrder): void {
  if (order === resolvedOrder) return;
  resolvedOrder = order;
  try {
    optionalGlobal.localStorage?.setItem(ORDER_KEY, order);
  } catch {
    // storage unavailable: the choice lasts until reload
  }
  hideListeners.forEach((fn) => fn());
}

interface Cached {
  rev: string;
  key: string;
  note: ScannedNote;
}
const cache = new Map<string, Cached>();
const pendingIds = new Set<string>();
const listeners = new Set<() => void>();
let stops: (() => void)[] = [];
let snapshot: { notes: ScannedNote[]; pending: boolean } = { notes: [], pending: false };

export const getRollup = () => snapshot;
export function subscribeRollup(fn: () => void): () => void {
  listeners.add(fn);
  return () => listeners.delete(fn);
}

const labelNames = (): string[] => getLabelDefs().map((l) => l.name);

function rebuild(): void {
  const entries = sortEntries(
    allEntries().filter((e) => e.trashedAt === null),
    "modified",
  );
  const key = labelNames().join("\n");
  const notes: ScannedNote[] = [];
  for (const e of entries) {
    const c = cache.get(e.id);
    if (c?.key === key)
      notes.push({ ...c.note, title: e.title, untitled: e.untitled, archived: e.archived });
  }
  snapshot = { notes, pending: pendingIds.size > 0 };
  listeners.forEach((fn) => fn());
}

async function scanOne(id: string, key: string, names: string[]): Promise<void> {
  try {
    const { text, rev: realRev } = await getText(id);
    const e = allEntries().find((x) => x.id === id);
    cache.set(id, {
      rev: realRev,
      key,
      note: {
        id,
        title: e?.title ?? "",
        untitled: e?.untitled ?? false,
        scan: scanNote(id, text, names),
      },
    });
  } catch (err) {
    if (!(err instanceof StorageError)) console.warn("could not scan note", err);
    cache.delete(id);
  } finally {
    pendingIds.delete(id);
    rebuild();
  }
}

function sync(): void {
  const names = labelNames();
  const key = names.join("\n");
  const live = new Set<string>();
  for (const e of allEntries()) {
    if (e.trashedAt !== null) continue;
    live.add(e.id);
    const c = cache.get(e.id);
    if ((c?.rev === e.rev && c.key === key) || pendingIds.has(e.id)) continue;
    pendingIds.add(e.id);
    void scanOne(e.id, key, names).then(() => {
      // The note may have changed while reading; one more pass picks that up.
      const cur = allEntries().find((x) => x.id === e.id);
      const c2 = cache.get(e.id);
      if (cur && c2 && c2.rev !== cur.rev && open) sync();
    });
  }
  for (const id of [...cache.keys()]) if (!live.has(id)) cache.delete(id);
  rebuild();
}

function startRollup(): void {
  if (stops.length) return;
  stops = [subscribeNotes(sync), subscribeLabels(sync)];
  sync();
}
function stopRollup(): void {
  stops.forEach((s) => s());
  stops = [];
}

export { saveText, getText };
/** What `writeBack` needs: pending editor text is flushed first, then read and saved with the rev read. */
export const noteWriteDeps = { getText, saveText, flush: flushPending };

/** Test hook: forget everything. */
export function resetViewsForTests(): void {
  stopRollup();
  open = null;
  cache.clear();
  pendingIds.clear();
  snapshot = { notes: [], pending: false };
}
