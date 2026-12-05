// Label definitions: pure list operations (add / rename / recolor / reorder / remove) and slot lookup.
// Pure and DOM-free (unit-tested). The stored list lives in the settings field `labels` (see ./index.ts).
// Renaming or removing a definition never touches note text: `[old name]` simply stops being a label.
import type { LabelColor, LabelDef } from "../settings/schema";

/** Hotkey slots: the first nine definitions answer to Ctrl/Cmd+Shift+1..9. */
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

/** The label for hotkey slot 1..9, or null when that slot has no definition. */
export function slotLabel(defs: readonly LabelDef[], slot: number): LabelDef | null {
  if (!Number.isInteger(slot) || slot < 1 || slot > MAX_SLOTS) return null;
  return defs[slot - 1] ?? null;
}

const normName = (s: string) => s.normalize("NFC").trim();

export function addLabel(defs: readonly LabelDef[], name: string, color: LabelColor): LabelDef[] {
  if (checkLabelName(defs, name) !== "ok") return [...defs];
  return [...defs, { name: normName(name), color }];
}

export function renameLabel(defs: readonly LabelDef[], index: number, name: string): LabelDef[] {
  const d = defs[index];
  if (!d || checkLabelName(defs, name, index) !== "ok") return [...defs];
  return defs.map((x, i) => (i === index ? { ...x, name: normName(name) } : x));
}

export function recolorLabel(
  defs: readonly LabelDef[],
  index: number,
  color: LabelColor,
): LabelDef[] {
  return defs.map((x, i) => (i === index ? { ...x, color } : x));
}

/** Move the label at `from` so it ends up at index `to` (clamped). */
export function moveLabel(defs: readonly LabelDef[], from: number, to: number): LabelDef[] {
  const out = [...defs];
  if (from < 0 || from >= out.length) return out;
  const t = Math.max(0, Math.min(out.length - 1, to));
  const [d] = out.splice(from, 1);
  out.splice(t, 0, d!);
  return out;
}

export function removeLabel(defs: readonly LabelDef[], index: number): LabelDef[] {
  return defs.filter((_, i) => i !== index);
}
