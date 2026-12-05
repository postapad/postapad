// Unmerged label copies: definitions a closed page left behind that could not be written because the stored file
// changed since. Pure helpers (parsing the stored list, the merge preview); the store keeps the list.
import { parseLabelsFile } from "@postapad/core";
import { LABEL_COLORS, type LabelColor, type LabelDef } from "../settings/schema";

/** One entry of the stored list. */
export interface UnmergedRaw {
  readonly text: string;
  readonly base: string | null;
  readonly at: number;
}

/** A copy as the dialog shows it. `labels` is null when its text cannot be read as label definitions. */
export interface UnmergedCopy {
  readonly text: string;
  readonly at: number;
  readonly labels: readonly LabelDef[] | null;
}

const isColor = (c: string | null): c is LabelColor =>
  c !== null && (LABEL_COLORS as readonly string[]).includes(c);

function asRaw(v: unknown): UnmergedRaw | null {
  if (typeof v !== "object" || v === null) return null;
  const o = v as Partial<UnmergedRaw>;
  if (typeof o.text !== "string" || (o.base !== null && typeof o.base !== "string")) return null;
  return { text: o.text, base: o.base, at: typeof o.at === "number" ? o.at : 0 };
}

/** The stored list (a bare object from an older build counts as a one-item list), or null when unreadable. */
export function parseUnmergedList(raw: string | null): UnmergedRaw[] | null {
  if (raw === null) return [];
  try {
    const v: unknown = JSON.parse(raw);
    const parsed = (Array.isArray(v) ? v : [v]).map(asRaw);
    return parsed.some((x) => x === null) ? null : (parsed as UnmergedRaw[]);
  } catch {
    return null;
  }
}

/** The label definitions in a copy's text, or null when the text is not a label file this build can read. */
export function copyLabels(text: string): LabelDef[] | null {
  const p = parseLabelsFile(text);
  if (p.status !== "valid") return null;
  return p.entries
    .filter((e) => e.usable)
    .map((e) => ({ name: e.name.normalize("NFC"), color: isColor(e.color) ? e.color : "gray" }));
}

export interface MergePreview {
  /** In the copy only: appended. */
  readonly added: readonly LabelDef[];
  /** In both with another colour: the copy's colour is taken. */
  readonly recolored: readonly { name: string; from: LabelColor; to: LabelColor }[];
  /** The list after merging: the current order, then the added ones. */
  readonly merged: readonly LabelDef[];
}

/** Union of the current definitions and a copy's. Nothing in the current list is removed or reordered. */
export function previewMerge(
  current: readonly LabelDef[],
  copy: readonly LabelDef[],
): MergePreview {
  const byName = new Map(current.map((d) => [d.name, d]));
  const added: LabelDef[] = [];
  const recolored: { name: string; from: LabelColor; to: LabelColor }[] = [];
  const seen = new Set<string>();
  for (const c of copy) {
    if (seen.has(c.name)) continue;
    seen.add(c.name);
    const cur = byName.get(c.name);
    if (!cur) added.push({ name: c.name, color: c.color });
    else if (cur.color !== c.color) recolored.push({ name: c.name, from: cur.color, to: c.color });
  }
  const to = new Map(recolored.map((r) => [r.name, r.to]));
  const merged = [
    ...current.map((d) => (to.has(d.name) ? { ...d, color: to.get(d.name)! } : d)),
    ...added,
  ];
  return { added, recolored, merged };
}
