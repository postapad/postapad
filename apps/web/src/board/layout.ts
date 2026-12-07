// Pure, DOM-free layout of the sticky board: card size, default places, moving, clamping, stacking order and
// the pruning rule. Positions are per device, never stored in note files; nothing here touches a note.

import { parseGroups, type Groups } from "./groups";

export const CARD_W = 208;
export const CARD_H = 176;
export const GAP = 32;
export const MIN_W = 120;
export const MIN_H = 96;
export const MAX_W = 640;
export const MAX_H = 640;
export const CIRCLE_SIZE = 176;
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
  /** Size set by resizing; a card without one has the default size of its shape. */
  w?: number;
  h?: number;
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
  if (cur?.z === topZ(stored) && Object.values(stored).filter((p) => p.z === cur.z).length === 1)
    return stored;
  const z = topZ(stored) + 1;
  const next = { ...stored, [id]: { ...cur, x: cur?.x ?? at.x, y: cur?.y ?? at.y, z } };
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
  const next = { ...stored, [id]: { ...stored[id], ...c, z } };
  return z > Z_LIMIT ? renumber(next) : next;
}

/** The size a card has: its own (after resizing) or the default of its shape. */
export function sizeOf(p: Pos | undefined, shape?: string): { w: number; h: number } {
  const circle = shape === "circle";
  return {
    w: p?.w ?? (circle ? CIRCLE_SIZE : CARD_W),
    h: p?.h ?? (circle ? CIRCLE_SIZE : CARD_H),
  };
}

export function clampSize(s: { w: number; h: number }): { w: number; h: number } {
  return {
    w: Math.round(Math.min(Math.max(s.w, MIN_W), MAX_W)),
    h: Math.round(Math.min(Math.max(s.h, MIN_H), MAX_H)),
  };
}

/** Gives a card a size (clamped); its place and stacking order stay. */
export function resizeCard(
  stored: Positions,
  id: string,
  to: { w: number; h: number },
  at: { x: number; y: number },
): Positions {
  const cur = stored[id];
  const c = clampSize(to);
  if (cur?.w === c.w && cur.h === c.h) return stored;
  return { ...stored, [id]: { x: cur?.x ?? at.x, y: cur?.y ?? at.y, z: cur?.z ?? 0, ...c } };
}

/** The size after Alt+arrow keys (Shift = larger step), or null for any other key. */
export function keyResize(
  key: string,
  shift: boolean,
  from: { w: number; h: number },
): { w: number; h: number } | null {
  const d = ARROWS[key];
  if (!d) return null;
  const s = shift ? BIG_STEP : STEP;
  return clampSize({ w: from.w + d[0] * s, h: from.h + d[1] * s });
}

/** A move by (dx, dy) of several cards at once: the shared delta is cut so that none leaves the board. */
export function clampDelta(
  stored: Positions,
  ids: readonly string[],
  dx: number,
  dy: number,
): { dx: number; dy: number } {
  let minX = Infinity;
  let minY = Infinity;
  for (const id of ids) {
    const p = stored[id];
    if (!p) continue;
    minX = Math.min(minX, p.x);
    minY = Math.min(minY, p.y);
  }
  if (minX === Infinity) return { dx: 0, dy: 0 };
  return { dx: Math.round(Math.max(dx, -minX)), dy: Math.round(Math.max(dy, -minY)) };
}

/** Moves several cards together by the same delta and puts them on top, keeping their stacking order. */
export function moveSet(
  stored: Positions,
  ids: readonly string[],
  dx: number,
  dy: number,
): Positions {
  const present = ids.filter((id) => stored[id]);
  if (present.length === 0) return stored;
  const d = clampDelta(stored, present, dx, dy);
  const next = { ...stored };
  let z = topZ(stored);
  present
    .sort((a, b) => stored[a]!.z - stored[b]!.z || (a < b ? -1 : 1))
    .forEach((id) => {
      const p = stored[id]!;
      next[id] = {
        ...p,
        x: Math.min(p.x + d.dx, MAX_COORD),
        y: Math.min(p.y + d.dy, MAX_COORD),
        z: ++z,
      };
    });
  return z > Z_LIMIT ? renumber(next) : next;
}

/** The first place of the default grid where a card of the default size overlaps no placed card. */
export function freeSlot(stored: Positions, areaWidth: number | null): { x: number; y: number } {
  const area = areaWidth === null ? null : { width: areaWidth, height: 0 };
  const rects = Object.values(stored).map((p) => ({ ...p, ...sizeOf(p) }));
  for (let i = 0; i < 10000; i++) {
    const c = defaultPos(i, area);
    const hit = rects.some(
      (r) => c.x < r.x + r.w && c.x + CARD_W > r.x && c.y < r.y + r.h && c.y + CARD_H > r.y,
    );
    if (!hit) return c;
  }
  return defaultPos(0, area);
}

/** Adds a card with a free place on top; an existing card is left as it is. */
export function addCard(stored: Positions, id: string, areaWidth: number | null): Positions {
  if (stored[id]) return stored;
  const next = { ...stored, [id]: { ...freeSlot(stored, areaWidth), z: topZ(stored) + 1 } };
  return topZ(next) > Z_LIMIT ? renumber(next) : next;
}

export function removeCard(stored: Positions, id: string): Positions {
  if (!stored[id]) return stored;
  const next = { ...stored };
  Reflect.deleteProperty(next, id);
  return next;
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
    Reflect.deleteProperty(out, id);
  }
  return out ?? stored;
}

// ---- stored form ----
export const LAYOUT_VERSION = 2;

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
    const { w, h } = p as Record<string, unknown>;
    if (finite(w) && finite(h)) Object.assign(out[id], clampSize({ w, h }));
  }
  return out;
}

/** What the board keeps on this device: the cards on it (with places and sizes) and the groups of cards. */
export interface Layout {
  items: Positions;
  groups: Groups;
}
export const EMPTY_LAYOUT: Layout = { items: {}, groups: {} };

export function parseLayout(raw: string | null | undefined): Layout {
  if (!raw) return EMPTY_LAYOUT;
  const items = parsePositions(raw);
  let groups: Groups = {};
  try {
    groups = parseGroups((JSON.parse(raw) as { groups?: unknown }).groups, items);
  } catch {
    // unusable groups are dropped
  }
  return { items, groups };
}

export function serializeLayout(l: Layout): string {
  return JSON.stringify({ v: LAYOUT_VERSION, items: l.items, groups: l.groups });
}

export const SIZE_PRESETS = ["small", "medium", "large"] as const;
export type SizePreset = (typeof SIZE_PRESETS)[number];
/** The size of a sticker for a preset; a circle stays square. */
export function presetSize(p: SizePreset, shape?: string): { w: number; h: number } {
  const circle = shape === "circle";
  switch (p) {
    case "small":
      return circle ? { w: 128, h: 128 } : { w: 152, h: 120 };
    case "large":
      return circle ? { w: 288, h: 288 } : { w: 360, h: 280 };
    default:
      return circle ? { w: CIRCLE_SIZE, h: CIRCLE_SIZE } : { w: CARD_W, h: CARD_H };
  }
}
