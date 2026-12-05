// Pure, DOM-free layout of the sticky board: card size, default places, moving, clamping, stacking order and
// the pruning rule. Positions are per device, never stored in note files; nothing here touches a note.

export const CARD_W = 208;
export const CARD_H = 176;
export const GAP = 16;
export const STEP = 16;
export const BIG_STEP = 64;
/** Pointer movement (px) before a press counts as a drag rather than a click. */
export const DRAG_THRESHOLD = 4;
/** The board never grows past this, so a corrupt stored value cannot place a card out of reach. */
export const MAX_COORD = 20000;
const Z_LIMIT = 100000;

export interface Pos {
  x: number;
  y: number;
  z: number;
}
export type Positions = Record<string, Pos>;
export interface Area {
  width: number;
  height: number;
}

const finite = (n: unknown): n is number => typeof n === "number" && Number.isFinite(n);

/** Keeps a card fully inside the area (never negative); an unknown or tiny area only floors at 0. */
export function clampPos(p: { x: number; y: number }, area: Area | null): { x: number; y: number } {
  const maxX = area ? Math.max(0, area.width - CARD_W) : MAX_COORD;
  const maxY = area ? Math.max(0, area.height - CARD_H) : MAX_COORD;
  return {
    x: Math.round(Math.min(Math.max(p.x, 0), Math.min(maxX, MAX_COORD))),
    y: Math.round(Math.min(Math.max(p.y, 0), Math.min(maxY, MAX_COORD))),
  };
}

/** Where the `index`-th card goes when it has no stored place: rows of cards from the top left. */
export function defaultPos(index: number, area: Area | null): { x: number; y: number } {
  const slot = CARD_W + GAP;
  const cols = Math.max(1, Math.floor(((area?.width ?? 3 * slot) - GAP) / slot));
  const col = index % cols;
  const row = Math.floor(index / cols);
  return { x: GAP + col * slot, y: GAP + row * (CARD_H + GAP) };
}

/** The place a card is drawn at: its stored place (kept inside the area) or its default one. */
export function placeOf(
  id: string,
  index: number,
  stored: Positions,
  area: Area | null,
): { x: number; y: number; z: number } {
  const p = stored[id];
  if (p) return { ...clampPos(p, area), z: p.z };
  return { ...clampPos(defaultPos(index, area), area), z: 0 };
}

export function topZ(stored: Positions): number {
  let z = 0;
  for (const p of Object.values(stored)) if (p.z > z) z = p.z;
  return z;
}

/** Renumbers stacking orders 1..n keeping their order, so z never grows without bound. */
function renumber(stored: Positions): Positions {
  const ids = Object.keys(stored).sort((a, b) => stored[a]!.z - stored[b]!.z || (a < b ? -1 : 1));
  const out: Positions = {};
  ids.forEach((id, i) => (out[id] = { ...stored[id]!, z: i + 1 }));
  return out;
}

/** Puts a card on top of all others. `at` is where it is now (used when it has no stored place yet). */
export function bringToFront(
  stored: Positions,
  id: string,
  at: { x: number; y: number },
): Positions {
  const cur = stored[id];
  if (
    cur &&
    cur.z === topZ(stored) &&
    Object.values(stored).filter((p) => p.z === cur.z).length === 1
  )
    return stored;
  const z = topZ(stored) + 1;
  const next = { ...stored, [id]: { x: cur?.x ?? at.x, y: cur?.y ?? at.y, z } };
  return z > Z_LIMIT ? renumber(next) : next;
}

/** Moves a card to a place (clamped) and puts it on top. */
export function placeCard(
  stored: Positions,
  id: string,
  to: { x: number; y: number },
  area: Area | null,
): Positions {
  const c = clampPos(to, area);
  const z = Math.max(stored[id]?.z ?? 0, topZ(stored)) + (stored[id]?.z === topZ(stored) ? 0 : 1);
  const next = { ...stored, [id]: { ...c, z } };
  return z > Z_LIMIT ? renumber(next) : next;
}

const ARROWS: Record<string, [number, number]> = {
  ArrowLeft: [-1, 0],
  ArrowRight: [1, 0],
  ArrowUp: [0, -1],
  ArrowDown: [0, 1],
};

/** The place after an arrow key (Shift = larger step), or null for any other key. */
export function keyMove(
  key: string,
  shift: boolean,
  from: { x: number; y: number },
): { x: number; y: number } | null {
  const d = ARROWS[key];
  if (!d) return null;
  const s = shift ? BIG_STEP : STEP;
  return { x: from.x + d[0] * s, y: from.y + d[1] * s };
}

/**
 * Drops the places of notes that no longer exist. Notes in the trash, archive or unpinned still exist, so
 * their places stay (they come back where they were). Returns the same object when nothing changed.
 */
export function pruneMissing(stored: Positions, existing: ReadonlySet<string>): Positions {
  let out: Positions | null = null;
  for (const id of Object.keys(stored)) {
    if (existing.has(id)) continue;
    out ??= { ...stored };
    delete out[id];
  }
  return out ?? stored;
}

// ---- stored form ----
export const POSITIONS_VERSION = 1;

/** Reads the stored JSON field by field; anything unusable is dropped, never thrown. */
export function parsePositions(raw: string | null | undefined): Positions {
  if (!raw) return {};
  let v: unknown;
  try {
    v = JSON.parse(raw);
  } catch {
    return {};
  }
  if (typeof v !== "object" || v === null) return {};
  const items = (v as { items?: unknown }).items;
  if (typeof items !== "object" || items === null || Array.isArray(items)) return {};
  const out: Positions = {};
  for (const [id, p] of Object.entries(items)) {
    if (typeof p !== "object" || p === null) continue;
    const { x, y, z } = p as Record<string, unknown>;
    if (!finite(x) || !finite(y)) continue;
    const c = clampPos({ x, y }, null);
    out[id] = { ...c, z: finite(z) ? Math.min(Math.max(Math.round(z), 0), Z_LIMIT * 2) : 0 };
  }
  return out;
}

export function serializePositions(p: Positions): string {
  return JSON.stringify({ v: POSITIONS_VERSION, items: p });
}
