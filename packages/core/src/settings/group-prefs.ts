// Per-profile preferences of the sidebar's group tree: how the notes inside a group are ordered, which groups are
// pinned to the top, which notes are folded away as "low attention", and how tall a note row is. They live in the
// settings (not in the note files), so the note format is untouched. Pure and DOM-free.
import { isUlid } from "../format/ulid";

/** Order of the notes inside a group. `manual` follows the user's drag order. */
export const GROUP_NOTE_SORTS = [
  "manual",
  "title-asc",
  "title-desc",
  "modified-desc",
  "modified-asc",
  "created-desc",
  "created-asc",
] as const;
export type GroupNoteSort = (typeof GROUP_NOTE_SORTS)[number];

/** A note row in the sidebar: one line, or the full row with its group and dates. */
export const NOTE_ROW_MODES = ["compact", "full"] as const;
export type NoteRowMode = (typeof NOTE_ROW_MODES)[number];

/** Pin priority range: a higher number sits higher (900 = at the very top). */
export const GROUP_PIN = { min: 1, max: 999, default: 500 } as const;

const MAX_PINS = 2_000;
const MAX_LOW = 10_000;
const MAX_ORDER_NOTES = 20_000;
const MAX_PATH = 1024;

const isObj = (v: unknown): v is Record<string, unknown> =>
  typeof v === "object" && v !== null && !Array.isArray(v);

export function normalizeGroupNoteSort(v: unknown): GroupNoteSort {
  return (GROUP_NOTE_SORTS as readonly unknown[]).includes(v) ? (v as GroupNoteSort) : "title-asc";
}

export function normalizeNoteRowMode(v: unknown): NoteRowMode {
  return (NOTE_ROW_MODES as readonly unknown[]).includes(v) ? (v as NoteRowMode) : "compact";
}

export const clampGroupPin = (n: number): number =>
  Math.min(GROUP_PIN.max, Math.max(GROUP_PIN.min, Math.round(n)));

/** Group path -> pin priority. Bad entries are dropped. */
export function normalizeGroupPins(v: unknown): Record<string, number> {
  const out: Record<string, number> = {};
  if (!isObj(v)) return out;
  let n = 0;
  for (const [path, p] of Object.entries(v)) {
    if (path === "" || path === "__proto__" || path.length > MAX_PATH) continue;
    if (typeof p !== "number" || !Number.isFinite(p)) continue;
    out[path] = clampGroupPin(p);
    if (++n >= MAX_PINS) break;
  }
  return out;
}

/** Valid note ids, upper-case, first occurrence kept. */
export function normalizeNoteIdList(v: unknown, max = MAX_LOW): string[] {
  if (!Array.isArray(v)) return [];
  const out = new Set<string>();
  for (const x of v as unknown[]) {
    if (isUlid(x)) out.add(x.toUpperCase());
    if (out.size >= max) break;
  }
  return [...out];
}

/** Group path -> note ids in the user's own order. */
export function normalizeGroupOrder(v: unknown): Record<string, string[]> {
  const out: Record<string, string[]> = {};
  if (!isObj(v)) return out;
  let total = 0;
  for (const [path, ids] of Object.entries(v)) {
    if (path === "" || path === "__proto__" || path.length > MAX_PATH) continue;
    const list = normalizeNoteIdList(ids, MAX_ORDER_NOTES);
    if (list.length === 0) continue;
    total += list.length;
    if (total > MAX_ORDER_NOTES) break;
    out[path] = list;
  }
  return out;
}
