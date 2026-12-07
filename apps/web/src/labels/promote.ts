// Promoting bracket text to a label: finding the undefined `[name]` at the caret and ranking the bracket words
// the user's notes use most. Pure and DOM-free. Undefined bracket text is never decorated in the editor; it only
// becomes a label when the user chooses "Make label".
import { findLabelMatches, labelCandidates, parseNote } from "@postapad/core";
import type { WithLabelCandidates } from "./defined";

/**
 * Where a new label is valid: "global" = every note (`.postapad/labels.json`), "note" = the open note only (its
 * frontmatter `labels` key, FORMAT.md 6.2).
 */
export type LabelScope = "global" | "note";

interface Sel {
  readonly from: number;
  readonly to: number;
}

/**
 * The undefined bracket name `[name]` the selection touches in the editor text, with its offsets, or null.
 * `defined` is every name that is a label in this note (the vault's plus its local labels).
 */
export function bracketAtCaret(
  view: string,
  sel: Sel,
  defined: readonly string[],
): { name: string; from: number; to: number } | null {
  const body = parseNote(view).source.body;
  const start = view.length - body.length;
  const lo = Math.min(sel.from, sel.to) - start;
  const hi = Math.max(sel.from, sel.to) - start;
  const known = new Set(defined.map((n) => n.normalize("NFC")));
  const open = labelCandidates(body).filter((n) => !known.has(n));
  for (const m of findLabelMatches(body, open)) {
    if (m.from <= hi && m.to >= lo) return { name: m.name, from: start + m.from, to: start + m.to };
  }
  return null;
}

export interface BracketWord {
  readonly name: string;
  /** Notes that use it. */
  readonly notes: number;
}

/** Undefined bracket names used in at least `minNotes` notes, most used first, at most `max`. */
export function topBracketWords(
  entries: Iterable<WithLabelCandidates & { trashedAt?: number | null }>,
  defined: readonly string[],
  minNotes = 2,
  max = 20,
): BracketWord[] {
  const known = new Set(defined.map((n) => n.normalize("NFC")));
  const counts = new Map<string, number>();
  for (const e of entries) {
    if (e.trashedAt != null || e.labelCandidates === null) continue;
    for (const c of e.labelCandidates) if (!known.has(c)) counts.set(c, (counts.get(c) ?? 0) + 1);
  }
  return [...counts]
    .filter(([, n]) => n >= minNotes)
    .map(([name, notes]) => ({ name, notes }))
    .sort((a, b) => b.notes - a.notes || (a.name < b.name ? -1 : a.name > b.name ? 1 : 0))
    .slice(0, max);
}
