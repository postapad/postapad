// Device-local state of the sticky board: where each card sits, and whether the board is shown. Places live in
// localStorage under a `postapad:` key (store names are prefixed) and never in a note (per device, never stored
// in note files). Only places of notes that no longer exist are pruned; this never deletes note data. Whether the board is open is in memory, like the backlinks.
import {
  bringToFront as front,
  parsePositions,
  placeCard,
  pruneMissing,
  serializePositions,
  type Area,
  type Positions,
} from "./layout";

export const POSITIONS_KEY = "postapad:board:positions";

export interface PositionStore {
  get(): Positions;
  /** Moves a card to a place (kept inside `area`) and puts it on top. */
  move(id: string, to: { x: number; y: number }, area: Area | null): void;
  /** Puts a card on top, remembering `at` as its place when it had none. */
  raise(id: string, at: { x: number; y: number }): void;
  /** Forgets places of notes that are not in `existing`. */
  prune(existing: ReadonlySet<string>): void;
  subscribe(fn: () => void): () => void;
}

/** A store over a Storage (localStorage in the app); every failure of the storage is ignored. */
export function createPositionStore(storage: Storage | undefined): PositionStore {
  const read = (): Positions => {
    try {
      return parsePositions(storage?.getItem(POSITIONS_KEY));
    } catch {
      return {};
    }
  };
  let cur = read();
  const listeners = new Set<() => void>();
  const emit = () => listeners.forEach((fn) => fn());
  const set = (next: Positions) => {
    if (next === cur) return;
    cur = next;
    try {
      storage?.setItem(POSITIONS_KEY, serializePositions(next));
    } catch {
      // The places are kept in memory for this session.
    }
    emit();
  };
  // Another window of this device moved a card.
  if (typeof addEventListener === "function")
    addEventListener("storage", (e) => {
      if (e.key !== POSITIONS_KEY && e.key !== null) return;
      cur = read();
      emit();
    });
  return {
    get: () => cur,
    move: (id, to, area) => set(placeCard(cur, id, to, area)),
    raise: (id, at) => set(front(cur, id, at)),
    prune: (existing) => set(pruneMissing(cur, existing)),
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

// ---- shown or hidden ----
let visible = false;
const listeners = new Set<() => void>();
export const isBoardVisible = (): boolean => visible;
export function subscribeBoard(fn: () => void): () => void {
  listeners.add(fn);
  return () => listeners.delete(fn);
}
export function setBoardVisible(v: boolean): void {
  if (v === visible) return;
  visible = v;
  listeners.forEach((fn) => fn());
}
export const toggleBoard = (): void => setBoardVisible(!visible);
