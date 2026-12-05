// Device-local state of the sticky board: which notes are on it, where each sticker sits and how big it is, which
// stickers are grouped, and whether the board is shown. All of it lives in localStorage under a `postapad:` key
// (store names are prefixed) and never in a note (per device, never stored in note files). Only entries of notes
// that no longer exist are pruned; this never deletes note data. Whether the board is open, the selection and the
// scroll/zoom of the board are in memory, like the backlinks.
import {
  addCard,
  bringToFront as front,
  moveSet,
  parseLayout,
  placeCard,
  removeCard,
  resizeCard,
  serializeLayout,
  pruneMissing,
  type Area,
  type Layout,
  type Positions,
} from "./layout";
import {
  expandSelection,
  groupCards,
  nextGroupId,
  pruneGroups,
  ungroupCards,
  type Groups,
} from "./groups";

export const LAYOUT_KEY = "postapad:board:layout";

export interface PositionStore {
  /** The stickers on the board with their places and sizes; a note not in it is not on the board. */
  get(): Positions;
  groups(): Groups;
  has(id: string): boolean;
  /** Puts a note on the board at a free place, or at `at` (kept inside the board). */
  add(id: string, areaWidth: number | null, at?: { x: number; y: number }): void;
  /** Takes a note off the board (it leaves its group); the note itself is untouched. */
  remove(id: string): void;
  /** Moves a card to a place (kept inside `area`) and puts it on top. */
  move(id: string, to: { x: number; y: number }, area: Area | null): void;
  /** Moves several cards together by the same delta and puts them on top. */
  moveMany(ids: readonly string[], dx: number, dy: number): void;
  /** Puts a card on top, remembering `at` as its place when it had none. */
  raise(id: string, at: { x: number; y: number }): void;
  resize(id: string, to: { w: number; h: number }, at: { x: number; y: number }): void;
  /** Groups the cards (and the groups they touch); fewer than two cards do nothing. */
  group(ids: Iterable<string>): void;
  ungroup(ids: Iterable<string>): void;
  /** Forgets entries of notes that are not in `existing`. */
  prune(existing: ReadonlySet<string>): void;
  subscribe(fn: () => void): () => void;
}

/** A store over a Storage (localStorage in the app); every failure of the storage is ignored. */
export function createPositionStore(storage: Storage | undefined): PositionStore {
  const read = (): Layout => {
    try {
      return parseLayout(storage?.getItem(LAYOUT_KEY));
    } catch {
      return parseLayout(null);
    }
  };
  let cur = read();
  const listeners = new Set<() => void>();
  const emit = () => listeners.forEach((fn) => fn());
  const set = (next: Layout) => {
    if (next.items === cur.items && next.groups === cur.groups) return;
    cur = next;
    try {
      storage?.setItem(LAYOUT_KEY, serializeLayout(next));
    } catch {
      // The layout is kept in memory for this session.
    }
    emit();
  };
  const items = (next: Positions): Layout => ({ items: next, groups: cur.groups });
  // Another window of this device changed the board.
  if (typeof addEventListener === "function")
    addEventListener("storage", (e) => {
      if (e.key !== LAYOUT_KEY && e.key !== null) return;
      cur = read();
      emit();
    });
  return {
    get: () => cur.items,
    groups: () => cur.groups,
    has: (id) => id in cur.items,
    add: (id, areaWidth, at) => {
      if (id in cur.items) return;
      const next = addCard(cur.items, id, areaWidth);
      set(items(at ? placeCard(next, id, at, null) : next));
    },
    remove: (id) => {
      const next = removeCard(cur.items, id);
      if (next === cur.items) return;
      set({
        items: next,
        groups: pruneGroups(cur.groups, (m) => m !== id),
      });
    },
    move: (id, to, area) => set(items(placeCard(cur.items, id, to, area))),
    moveMany: (ids, dx, dy) => set(items(moveSet(cur.items, ids, dx, dy))),
    raise: (id, at) => set(items(front(cur.items, id, at))),
    resize: (id, to, at) => set(items(resizeCard(cur.items, id, to, at))),
    group: (ids) => {
      const groups = groupCards(
        cur.groups,
        [...ids].filter((id) => id in cur.items),
        nextGroupId(cur.groups),
      );
      if (groups !== cur.groups) set({ items: cur.items, groups });
    },
    ungroup: (ids) => {
      const groups = ungroupCards(cur.groups, ids);
      if (groups !== cur.groups) set({ items: cur.items, groups });
    },
    prune: (existing) => {
      const next = pruneMissing(cur.items, existing);
      if (next === cur.items) return;
      set({ items: next, groups: pruneGroups(cur.groups, (m) => m in next) });
    },
    subscribe: (fn) => {
      listeners.add(fn);
      return () => listeners.delete(fn);
    },
  };
}

let shared: PositionStore | null = null;
export function positionStore(): PositionStore {
  return (shared ??= createPositionStore(globalThis.localStorage));
}
export function resetPositionStoreForTests(): void {
  shared = null;
}

// ---- in-memory state: shown or hidden, way back, selection, view ----
let visible = false;
let backOffered = false;
let selection: ReadonlySet<string> = new Set();
const listeners = new Set<() => void>();
const emit = () => listeners.forEach((fn) => fn());
export const isBoardVisible = (): boolean => visible;
export function subscribeBoard(fn: () => void): () => void {
  listeners.add(fn);
  return () => listeners.delete(fn);
}
export function setBoardVisible(v: boolean): void {
  if (v === visible) return;
  visible = v;
  if (v) backOffered = false;
  emit();
}
export const toggleBoard = (): void => setBoardVisible(!visible);

/** The board is left for a note opened from it: the editor then offers the way back. */
export function openedFromBoard(): void {
  visible = false;
  backOffered = true;
  emit();
}
export const isBackOffered = (): boolean => backOffered;
export function backToBoard(): void {
  backOffered = false;
  setBoardVisible(true);
  emit();
}

export const getSelection = (): ReadonlySet<string> => selection;
export function setSelection(ids: Iterable<string>): void {
  const next = new Set(ids);
  if (next.size === selection.size && [...next].every((id) => selection.has(id))) return;
  selection = next;
  emit();
}
/** Groups the selected stickers; `visibleIds` limits it to the stickers that are shown. */
export function groupSelection(visibleIds: ReadonlySet<string>): void {
  const st = positionStore();
  st.group([...selection].filter((id) => visibleIds.has(id)));
  setSelection(expandSelection(st.groups(), selection));
}
export function ungroupSelection(): void {
  const st = positionStore();
  st.ungroup(selection);
}

/** Scroll and zoom of the board, kept while a note is open in the editor. */
export interface BoardView {
  left: number;
  top: number;
  zoom: number;
}
export const ZOOMS = [0.5, 0.75, 1, 1.25, 1.5, 2] as const;
const view: BoardView = { left: 0, top: 0, zoom: 1 };
export const boardView = (): BoardView => view;
export function setBoardView(v: Partial<BoardView>): void {
  Object.assign(view, v);
}
export function stepZoom(dir: 1 | -1): void {
  const i = ZOOMS.findIndex((z) => z >= view.zoom - 1e-6);
  const at = i < 0 ? ZOOMS.length - 1 : i;
  view.zoom = ZOOMS[Math.min(Math.max(at + dir, 0), ZOOMS.length - 1)]!;
  emit();
}
export function resetZoom(): void {
  view.zoom = 1;
  emit();
}

/** Width of the board as last measured, for choosing free places of new stickers. */
let lastWidth: number | null = null;
export const setBoardWidth = (w: number): void => void (lastWidth = w > 0 ? w : null);
export const boardWidth = (): number | null => lastWidth;

/** Puts a note on the board where there is room (used by the commands and the context menu). */
export function addToBoard(id: string): void {
  positionStore().add(id, lastWidth);
}
export function removeFromBoard(id: string): void {
  positionStore().remove(id);
  if (selection.has(id)) setSelection([...selection].filter((s) => s !== id));
}
