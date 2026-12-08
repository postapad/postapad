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
import {
  isPropertiesVisible,
  setPropertiesVisible,
  subscribeProperties,
} from "../properties/store";
import {
  isOutlineVisible,
  setOutlineVisible,
  subscribeOutlinePanel,
} from "../panels/outline/store";
import {
  isBacklinksVisible,
  setBacklinksVisible,
  subscribeBacklinksPanel,
} from "../panels/backlinks/store";

import { getView } from "./registry";

/** The id of a registered view (see registry.ts). */
export type ViewKind = string;

/** The views that read labels, checkboxes and dates from every note. */
const usesRollup = (k: ViewKind | null): boolean => k !== null && getView(k)?.rollup === true;

let open: ViewKind | null = null;
const viewListeners = new Set<() => void>();
export const getOpenView = (): ViewKind | null => open;
export function subscribeViews(fn: () => void): () => void {
  viewListeners.add(fn);
  return () => viewListeners.delete(fn);
}
export function openView(kind: ViewKind | null, opts: { expanded?: boolean } = {}): void {
  if (open === kind) {
    if (opts.expanded) setViewExpanded(true);
    return;
  }
  open = kind;
  expanded = opts.expanded === true; // a view opens in the side panel unless it asks for the full pane
  if (kind !== null) {
    // One right-hand slot: the view replaces whichever other right panel is open.
    setPropertiesVisible(false);
    setOutlineVisible(false);
    setBacklinksVisible(false);
  }
  if (usesRollup(kind) || holds > 0) startRollup();
  else stopRollup();
  viewListeners.forEach((fn) => fn());
}
export const closeViews = (): void => openView(null);

// Expanded (fills the main pane) and the side panel's width: this session only, not persisted.
let expanded = false;
export const isViewExpanded = (): boolean => expanded;
export function setViewExpanded(v: boolean): void {
  if (v === expanded || open === null) return;
  expanded = v;
  viewListeners.forEach((fn) => fn());
}
export const VIEWS_WIDTH = { min: 280, default: 360 } as const;
let panelWidth: number = VIEWS_WIDTH.default;
export const getViewsWidth = (): number => panelWidth;
export function setViewsWidth(w: number): void {
  const next = Math.max(VIEWS_WIDTH.min, Math.round(w));
  if (next === panelWidth) return;
  panelWidth = next;
  viewListeners.forEach((fn) => fn());
}
// Opening another right panel (properties, outline, backlinks) puts the view away.
for (const [visible, subscribe] of [
  [isPropertiesVisible, subscribeProperties],
  [isOutlineVisible, subscribeOutlinePanel],
  [isBacklinksVisible, subscribeBacklinksPanel],
] as const)
  subscribe(() => {
    if (visible() && open !== null) closeViews();
  });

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
/** Notes that still could not be read after every retry; the next sync tries them again. */
const failedIds = new Set<string>();
let snapshot: { notes: ScannedNote[]; pending: boolean; failed: number } = {
  notes: [],
  pending: false,
  failed: 0,
};

/** Waits before the next read attempt of a note that failed for a reason other than "gone". */
export const scanRetry = { delays: [400, 1000, 2500, 6000, 12000] as number[], recheckMs: 20000 };
/** Other users of the index (reminders) that keep it running while no view is open. */
let holds = 0;
const isOpen = (): boolean => open !== null || holds > 0;

/** Keeps the note index built and current until the returned function is called. */
export function holdRollup(): () => void {
  holds++;
  startRollup();
  let released = false;
  return () => {
    if (released) return;
    released = true;
    holds--;
    if (holds === 0 && !usesRollup(open)) stopRollup();
  };
}
const sleep = (ms: number): Promise<void> => new Promise((r) => setTimeout(r, ms));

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
  snapshot = { notes, pending: pendingIds.size > 0, failed: failedIds.size };
  listeners.forEach((fn) => fn());
}

/**
 * Reads and scans one note. A note that cannot be read is never dropped silently: it stays pending while it is
 * retried with a growing delay, and only when every retry failed does it count as failed (shown to the user,
 * and tried again on the next sync). Only a note that is gone ("not-found") leaves the index at once.
 */
async function scanOne(id: string, key: string, names: string[]): Promise<void> {
  failedIds.delete(id);
  try {
    for (let attempt = 0; ; attempt++) {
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
        return;
      } catch (err) {
        cache.delete(id);
        if (err instanceof StorageError && err.code === "not-found") return;
        if (!(err instanceof StorageError)) console.warn("could not scan note", err);
        const delay = scanRetry.delays[attempt];
        const still = allEntries().some((x) => x.id === id && x.trashedAt === null);
        if (delay === undefined || !isOpen() || !still) {
          if (isOpen() && still) failedIds.add(id);
          return;
        }
        await sleep(delay);
        if (!isOpen()) return;
      }
    }
  } finally {
    pendingIds.delete(id);
    rebuild();
    armFailedRetry();
  }
}

let failedTimer: ReturnType<typeof setTimeout> | null = null;
function armFailedRetry(): void {
  if (failedTimer !== null || failedIds.size === 0 || !isOpen()) return;
  failedTimer = setTimeout(() => {
    failedTimer = null;
    if (isOpen()) sync();
  }, scanRetry.recheckMs);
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
      if (cur && c2 && c2.rev !== cur.rev && isOpen()) sync();
    });
  }
  for (const id of [...cache.keys()]) if (!live.has(id)) cache.delete(id);
  for (const id of [...failedIds]) if (!live.has(id)) failedIds.delete(id);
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
  if (failedTimer !== null) clearTimeout(failedTimer);
  failedTimer = null;
  open = null;
  cache.clear();
  pendingIds.clear();
  failedIds.clear();
  snapshot = { notes: [], pending: false, failed: 0 };
}
