// Label definitions: pure list operations (add / rename / recolor / reorder / remove) and slot lookup.
// Pure and DOM-free (unit-tested). The stored list lives in the vault file `.postapad/labels.json` (or, for
// session-only storage, the settings field `labels`); see ./store.ts.
// The operations are generic and copy entries with spread, so extra fields the store attaches (a key that ties
// an entry to its place in the file) survive every edit.
// Renaming or removing a definition never touches note text: `[old name]` simply stops being a label.
import type { LabelColor, LabelDef } from "../settings/schema";

/** Hotkey slots: Ctrl/Cmd+Shift+1..9. */
export const MAX_SLOTS = 9;

export type NameCheck = "ok" | "empty" | "invalid" | "duplicate";

const FORBIDDEN = /[[\]\r\n]/;

/** Names are compared after NFC; brackets and line breaks are not allowed (they would break `[name]`). */
export function checkLabelName(defs: readonly LabelDef[], name: string, selfIndex = -1): NameCheck {
  const n = name.normalize("NFC").trim();
  if (n === "") return "empty";
  if (FORBIDDEN.test(n)) return "invalid";
  if (defs.some((d, i) => i !== selfIndex && d.name === n)) return "duplicate";
  return "ok";
}

export const labelNames = (defs: readonly LabelDef[]): string[] => defs.map((d) => d.name);

/**
 * The label for hotkey slot 1..9, or null when that slot has no definition. Entries that carry a resolved
 * `slot` (from the vault file) are looked up by it; plain lists use their order.
 */
export function slotLabel<T extends LabelDef & { slot?: number | null }>(
  defs: readonly T[],
  slot: number,
): T | null {
  if (!Number.isInteger(slot) || slot < 1 || slot > MAX_SLOTS) return null;
  if (defs.some((d) => d.slot !== undefined)) return defs.find((d) => d.slot === slot) ?? null;
  return defs[slot - 1] ?? null;
}

/** The hotkey slot of the entry at `index` (1..9), or null. */
export function slotOf(
  defs: readonly (LabelDef & { slot?: number | null })[],
  index: number,
): number | null {
  const d = defs[index];
  if (!d) return null;
  if (defs.some((x) => x.slot !== undefined)) return d.slot ?? null;
  return index < MAX_SLOTS ? index + 1 : null;
}

const normName = (s: string) => s.normalize("NFC").trim();

export function addLabel<T extends LabelDef>(
  defs: readonly T[],
  name: string,
  color: LabelColor,
): (T | LabelDef)[] {
  if (checkLabelName(defs, name) !== "ok") return [...defs];
  return [...defs, { name: normName(name), color }];
}

export function renameLabel<T extends LabelDef>(
  defs: readonly T[],
  index: number,
  name: string,
): T[] {
  const d = defs[index];
  if (!d || checkLabelName(defs, name, index) !== "ok") return [...defs];
  return defs.map((x, i) => (i === index ? { ...x, name: normName(name) } : x));
}

export function recolorLabel<T extends LabelDef>(
  defs: readonly T[],
  index: number,
  color: LabelColor,
): T[] {
  return defs.map((x, i) => (i === index ? { ...x, color } : x));
}

/** Move the label at `from` so it ends up at index `to` (clamped). */
export function moveLabel<T extends LabelDef>(defs: readonly T[], from: number, to: number): T[] {
  const out = [...defs];
  if (from < 0 || from >= out.length) return out;
  const t = Math.max(0, Math.min(out.length - 1, to));
  const [d] = out.splice(from, 1);
  out.splice(t, 0, d!);
  return out;
}

export function removeLabel<T extends LabelDef>(defs: readonly T[], index: number): T[] {
  return defs.filter((_, i) => i !== index);
}
