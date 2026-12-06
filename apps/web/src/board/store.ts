// Device-local state of the sticky board: which notes are on it, where each sticker sits and how big it is, which
// stickers are grouped, and whether the board is shown. All of it lives in localStorage under a `postapad:` key
// (store names are prefixed) and never in a note (per device, never stored in note files). Only entries of notes
// that no longer exist are pruned; this never deletes note data. Whether the board is open, the selection and the
// scroll/zoom of the board are in memory, like the backlinks.
import { closeViews } from "../views/store";
import { names } from "../profiles/active";
import {
  addCard,
  bringToFront as front,
  moveSet,
  placeCard,
  removeCard,
  resizeCard,
  pruneMissing,
  type Area,
  type Layout,
  type Positions,
} from "./layout";
import {
  activeBoard,
  createBoard as createBoardIn,
  parseBoards,
  renameBoard as renameBoardIn,
  restoreBoard as restoreBoardIn,
  serializeBoards,
  switchBoard as switchBoardIn,
  trashBoard,
  type Board,
  type BoardsState,
} from "./boards";
import {
  expandSelection,
  groupCards,
  nextGroupId,
  pruneGroups,
  ungroupCards,
  type Groups,
} from "./groups";

export const LAYOUT_KEY = names().boardLayout;

export interface BoardInfo {
  id: string;
  /** Empty: show the default name. */
  name: string;
}

export interface PositionStore {
  /** The stickers on the active board with their places and sizes; a note not in it is not on that board. */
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
  /** Forgets entries of notes that are not in `existing` (on every board). */
  prune(existing: ReadonlySet<string>): void;
  // ---- several boards ----
  boards(): BoardInfo[];
  activeId(): string;
  /** Boards that were deleted and can be restored. */
  deletedBoards(): BoardInfo[];
  /** Makes a new empty board and shows it; returns its id. */
  createBoard(name: string): string;
  renameBoard(id: string, name: string): void;
  switchBoard(id: string): void;
  /** Moves a board to the trash (the last board stays); false when nothing was done. */
  deleteBoard(id: string): boolean;
  restoreBoard(id: string): void;
  subscribe(fn: () => void): () => void;
}

/** A store over a Storage (localStorage in the app); every failure of the storage is ignored. */
export function createPositionStore(storage: Storage | undefined): PositionStore {
  const read = (): BoardsState => {
    try {
      return parseBoards(storage?.getItem(LAYOUT_KEY));
    } catch {
      return parseBoards(null);
    }
  };
  let st = read();
  let cur: Layout = activeBoard(st);
  const listeners = new Set<() => void>();
  const emit = () => listeners.forEach((fn) => fn());
  const save = (next: BoardsState) => {
    if (next === st) return;
    st = next;
    cur = activeBoard(st);
    try {
      storage?.setItem(LAYOUT_KEY, serializeBoards(st));
    } catch {
      // The boards are kept in memory for this session.
    }
    emit();
  };
  const set = (next: Layout) => {
    if (next.items === cur.items && next.groups === cur.groups) return;
    save({
      ...st,
      boards: st.boards.map((b) => (b.id === st.active ? { ...b, ...next } : b)),
    });
  };
  const items = (next: Positions): Layout => ({ items: next, groups: cur.groups });
  // Another window of this device changed the boards.
  if (typeof addEventListener === "function")
    addEventListener("storage", (e) => {
      if (e.key !== LAYOUT_KEY && e.key !== null) return;
      st = read();
      cur = activeBoard(st);
      emit();
    });
  const info = (b: Board): BoardInfo => ({ id: b.id, name: b.name });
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
      const clean = (b: Board): Board => {
        const next = pruneMissing(b.items, existing);
        if (next === b.items) return b;
        return { ...b, items: next, groups: pruneGroups(b.groups, (m) => m in next) };
      };
      const boards = st.boards.map(clean);
      const trash = st.trash.map(clean);
      if (boards.some((b, i) => b !== st.boards[i]) || trash.some((b, i) => b !== st.trash[i]))
        save({ ...st, boards, trash });
    },
    boards: () => st.boards.map(info),
    activeId: () => st.active,
    deletedBoards: () => st.trash.map(info),
    createBoard: (name) => {
      save(createBoardIn(st, name));
      return st.active;
    },
    renameBoard: (id, name) => save(renameBoardIn(st, id, name)),
    switchBoard: (id) => save(switchBoardIn(st, id)),
    deleteBoard: (id) => {
      const next = trashBoard(st, id);
      const changed = next !== st;
      save(next);
      return changed;
    },
    restoreBoard: (id) => save(restoreBoardIn(st, id)),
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
const OPEN_KEY = names().boardOpen;
const readOpen = (): boolean => {
  try {
    return globalThis.localStorage.getItem(OPEN_KEY) === "1";
  } catch {
    return false;
  }
};
const writeOpen = (v: boolean): void => {
  try {
    globalThis.localStorage.setItem(OPEN_KEY, v ? "1" : "0");
  } catch {
    // Kept in memory for this session.
  }
};
let visible = readOpen();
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
  writeOpen(v);
  if (v) {
    backOffered = false;
    closeViews(); // the board and an open view are exclusive
  }
  emit();
}
export const toggleBoard = (): void => setBoardVisible(!visible);

/** The board is left for a note opened from it: the editor then offers the way back. */
export function openedFromBoard(): void {
  visible = false;
  writeOpen(false);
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
  const z = view.zoom;
  const next =
    dir > 0 ? ZOOMS.find((s) => s > z + 1e-6) : [...ZOOMS].reverse().find((s) => s < z - 1e-6);
  view.zoom = next ?? z;
  emit();
}
/** Sets the zoom to any value inside the allowed range (wheel and pinch zoom). */
export function setZoom(z: number): void {
  const next = Math.min(Math.max(z, ZOOMS[0]), ZOOMS[ZOOMS.length - 1]!);
  if (Math.abs(next - view.zoom) < 1e-4) return;
  view.zoom = next;
  emit();
}
export function resetZoom(): void {
  view.zoom = 1;
  emit();
}

/** Ctrl+0 with the board focused resets the board zoom instead of the interface size; true when it did. */
export function resetZoomIfBoardFocused(): boolean {
  if (!visible || typeof document === "undefined") return false;
  if (!document.activeElement?.closest(".board-pane")) return false;
  // At the default zoom there is nothing to reset: the key goes on to reset the interface size.
  if (Math.abs(view.zoom - 1) < 1e-4) return false;
  resetZoom();
  return true;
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

// ---- connecting two stickers from the keyboard ----
let connectFrom: string | null = null;
export const getConnectFrom = (): string | null => connectFrom;
/** Opens the picker that links the given sticker's note to another sticker's note (null closes it). */
export function startConnect(id: string | null): void {
  if (connectFrom === id) return;
  connectFrom = id;
  emit();
}
