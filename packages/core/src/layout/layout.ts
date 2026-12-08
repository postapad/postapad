// Where the app's panes live: in a slot of the main window or in a window of their own. Pure and DOM-free
// (unit-tested). Only the panes the first slice moves are known yet; an id this build does not know (written by a
// newer build) is kept in `unknown`, never dropped (nothing a newer build wrote is lost).

/** The panes the layout knows. */
export const PANE_IDS = ["notes", "groups", "properties", "outline", "backlinks"] as const;
export type PaneId = (typeof PANE_IDS)[number];

export const PANE_SLOTS = ["left", "right", "bottom"] as const;
export type PaneSlot = (typeof PANE_SLOTS)[number];

/** Panes the user can move between slots (the note list stays where it is: it is the sidebar itself). */
export const MOVABLE_PANES: readonly PaneId[] = ["groups", "properties", "outline", "backlinks"];

/** Panes that may live in a window of their own. */
export const WINDOWABLE_PANES: readonly PaneId[] = ["groups"];

export interface Layout {
  /** Each pane is in at most one slot or in `windows`; the order is the order on screen. */
  slots: Record<PaneSlot, PaneId[]>;
  /** Panes shown in a window of their own (their home slot is where they return to). */
  windows: PaneId[];
  /** Panes the user hid. */
  hidden: PaneId[];
  /** Height in px a stacked pane was dragged to (the pane above a divider); a pane without one takes its natural share. */
  sizes: Partial<Record<PaneId, number>>;
  /** Ids of panes a newer build wrote; kept as they are. */
  unknown: string[];
}

export const PANE_HEIGHT = { min: 80, max: 4000 } as const;

/** Today's shell: the sidebar (notes, then groups) on the left, the details on the right. */
export const DEFAULT_LAYOUT: Layout = {
  slots: {
    left: ["notes", "groups"],
    right: ["properties", "outline", "backlinks"],
    bottom: [],
  },
  windows: [],
  hidden: [],
  sizes: {},
  unknown: [],
};

export const isPaneId = (v: unknown): v is PaneId =>
  typeof v === "string" && (PANE_IDS as readonly string[]).includes(v);

const strings = (v: unknown): string[] =>
  Array.isArray(v) ? v.filter((x): x is string => typeof x === "string") : [];

/**
 * A valid layout from any stored value: every known pane exactly once (a pane that is in no slot returns to its
 * default slot; a repeated one keeps its first place), a window only for a windowable pane, unknown ids kept.
 */
export function normalizeLayout(raw: unknown): Layout {
  const o = typeof raw === "object" && raw !== null ? (raw as Record<string, unknown>) : {};
  const slotsRaw =
    typeof o.slots === "object" && o.slots !== null ? (o.slots as Record<string, unknown>) : {};
  const seen = new Set<PaneId>();
  const unknown: string[] = [];
  const keepUnknown = (id: string): void => {
    if (!unknown.includes(id)) unknown.push(id);
  };
  const slots: Record<PaneSlot, PaneId[]> = { left: [], right: [], bottom: [] };
  // A window placement wins over a slot: the pane is in its window, and its slot entry is where it returns to.
  const windows: PaneId[] = [];
  for (const id of strings(o.windows)) {
    if (!isPaneId(id)) keepUnknown(id);
    else if (WINDOWABLE_PANES.includes(id) && !windows.includes(id)) windows.push(id);
  }
  for (const slot of PANE_SLOTS) {
    for (const id of strings(slotsRaw[slot])) {
      if (!isPaneId(id)) keepUnknown(id);
      else if (!seen.has(id)) {
        seen.add(id);
        slots[slot].push(id);
      }
    }
  }
  for (const slot of PANE_SLOTS) {
    for (const id of DEFAULT_LAYOUT.slots[slot]) {
      if (!seen.has(id)) {
        seen.add(id);
        slots[slot].push(id);
      }
    }
  }
  const hidden: PaneId[] = [];
  for (const id of strings(o.hidden)) {
    if (!isPaneId(id)) keepUnknown(id);
    else if (!hidden.includes(id)) hidden.push(id);
  }
  for (const id of strings(o.unknown)) keepUnknown(id);
  const sizes: Layout["sizes"] = {};
  const rawSizes =
    typeof o.sizes === "object" && o.sizes !== null ? (o.sizes as Record<string, unknown>) : {};
  for (const [id, v] of Object.entries(rawSizes)) {
    if (!isPaneId(id)) continue;
    if (typeof v === "number" && Number.isFinite(v))
      sizes[id] = Math.round(Math.min(PANE_HEIGHT.max, Math.max(PANE_HEIGHT.min, v)));
  }
  return { slots, windows, hidden, sizes, unknown };
}

export const isPaneInWindow = (l: Layout, id: PaneId): boolean => l.windows.includes(id);

/** The layout with `id` in its own window (`open`) or back in its slot. Same object when nothing changes. */
export function withPaneWindow(l: Layout, id: PaneId, open: boolean): Layout {
  if (open === l.windows.includes(id)) return l;
  if (open && !WINDOWABLE_PANES.includes(id)) return l;
  return { ...l, windows: open ? [...l.windows, id] : l.windows.filter((w) => w !== id) };
}

const sizesWithout = (sizes: Layout["sizes"], id: PaneId): Layout["sizes"] =>
  Object.fromEntries(Object.entries(sizes).filter(([k]) => k !== id));

/** The slot a pane sits in (its home slot while it is in a window). */
export function paneSlot(l: Layout, id: PaneId): PaneSlot {
  return PANE_SLOTS.find((slot) => l.slots[slot].includes(id)) ?? "left";
}

/** The layout with `id` moved to the end of `slot` (and out of its window). Same object when nothing changes. */
export function movePane(l: Layout, id: PaneId, slot: PaneSlot): Layout {
  if (!MOVABLE_PANES.includes(id)) return l;
  if (paneSlot(l, id) === slot && !l.windows.includes(id)) return l;
  const slots = { left: [...l.slots.left], right: [...l.slots.right], bottom: [...l.slots.bottom] };
  for (const k of PANE_SLOTS) slots[k] = slots[k].filter((p) => p !== id);
  slots[slot].push(id);
  const sizes = sizesWithout(l.sizes, id);
  return { ...l, slots, sizes, windows: l.windows.filter((w) => w !== id) };
}

/** The layout with the height of `id` set (`null`: back to its natural share). */
export function withPaneHeight(l: Layout, id: PaneId, px: number | null): Layout {
  const rest = sizesWithout(l.sizes, id);
  if (px === null) return { ...l, sizes: rest };
  return {
    ...l,
    sizes: { ...rest, [id]: Math.round(Math.min(PANE_HEIGHT.max, Math.max(PANE_HEIGHT.min, px))) },
  };
}

/** The panes of `slot` the user can reorder: the note list and the group tree the sidebar draws are not among them. */
const reorderable = (l: Layout, slot: PaneSlot): PaneId[] =>
  l.slots[slot].filter(
    (p) => p !== "notes" && !l.windows.includes(p) && !(slot === "left" && p === "groups"),
  );

/** Whether `id` has a neighbour to swap places with in its slot (`-1`: the pane above, `1`: the one below). */
export function canReorderPane(l: Layout, id: PaneId, delta: -1 | 1): boolean {
  const list = reorderable(l, paneSlot(l, id));
  const i = list.indexOf(id);
  return i >= 0 && i + delta >= 0 && i + delta < list.length;
}

/**
 * The layout with `id` one place up or down among the panes of its slot. Same object when it cannot move. The sizes
 * stay with their panes (a size is the height of that pane).
 */
export function reorderPane(l: Layout, id: PaneId, delta: -1 | 1): Layout {
  if (!canReorderPane(l, id, delta)) return l;
  const slot = paneSlot(l, id);
  const list = reorderable(l, slot);
  const other = list[list.indexOf(id) + delta]!;
  const ids = [...l.slots[slot]];
  const a = ids.indexOf(id);
  const b = ids.indexOf(other);
  ids[a] = other;
  ids[b] = id;
  return { ...l, slots: { ...l.slots, [slot]: ids } };
}
