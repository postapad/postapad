// Editor edits for labels, pure (unit-tested): insert `[name]` at the caret, resolve / unresolve the label at the
// caret. Offsets are line-view offsets ("\n" separated, as EditorAdapter.getLineView()). Resolving only adds a `~~`
// pair around the label and unresolving only removes exactly that pair (core's resolveLabel / unresolveLabel decide
// what is safe), so nothing else in the note changes and nothing is ever deleted.
import { findLabelMatches, parseNote, resolveLabel, unresolveLabel } from "@postapad/core";
import type { FormatEdit } from "../editor/formatting";

interface Sel {
  from: number;
  to: number;
}

/** Insert `[name]` after the selection (selected text is never replaced); the caret ends up after the label. */
export function labelInsertEdit(view: string, sel: Sel, name: string): FormatEdit {
  const at = Math.max(sel.from, sel.to);
  const insert = `[${name}]`;
  return { from: at, to: at, insert, selFrom: at + insert.length, selTo: at + insert.length };
}

/**
 * The label whose extent (with its `~~` pair when resolved) touches the selection: that extent and its state.
 * `inside` asks for a selection strictly inside the extent (a caret at either edge does not count).
 */
export function labelAtCaret(
  view: string,
  sel: Sel,
  names: readonly string[],
  inside = false,
): { from: number; to: number; resolved: boolean } | null {
  const body = parseNote(view).source.body;
  const start = view.length - body.length;
  const lo = Math.min(sel.from, sel.to) - start;
  const hi = Math.max(sel.from, sel.to) - start;
  for (const m of findLabelMatches(body, names)) {
    const a = m.wrap?.from ?? m.from;
    const b = m.wrap?.to ?? m.to;
    if (inside ? a < lo && hi < b : a <= hi && b >= lo)
      return { from: start + a, to: start + b, resolved: m.resolved };
  }
  return null;
}

/**
 * Resolve the open label under the selection, or unresolve the resolved one. The target is the first label whose
 * extent (with its `~~` pair when resolved) touches the selection. Null when there is none or the change is not
 * safe (for example a label inside a larger strikethrough). Resolving writes the stamp after the closing `~~`
 * when `at` is given and unresolving removes it; the caret stays before the stamp.
 */
export function labelToggleEdit(
  view: string,
  sel: Sel,
  names: readonly string[],
  /** The time to stamp when resolving (docs/FORMAT.md 6.4); null or absent: no stamp. */
  at?: string | null,
): FormatEdit | null {
  const body = parseNote(view).source.body;
  const start = view.length - body.length;
  const matches = findLabelMatches(body, names);
  const lo = Math.min(sel.from, sel.to) - start;
  const hi = Math.max(sel.from, sel.to) - start;
  const index = matches.findIndex((m) => {
    const a = m.wrap?.from ?? m.from;
    const b = m.wrap?.to ?? m.to;
    return a <= hi && b >= lo;
  });
  const m = matches[index];
  if (!m) return null;
  const next = m.resolved
    ? unresolveLabel(body, names, index)
    : resolveLabel(body, names, index, at);
  if (next === body) return null;
  let p = 0;
  while (p < body.length && p < next.length && body[p] === next[p]) p++;
  let s = 0;
  while (
    s < body.length - p &&
    s < next.length - p &&
    body[body.length - 1 - s] === next[next.length - 1 - s]
  )
    s++;
  const a = m.wrap?.from ?? m.from;
  const b = m.wrap?.to ?? m.to;
  // A selection inside the label stays inside it (on the same characters), so the Resolve / Reopen button stays
  // under the caret; from an edge the caret ends after the label.
  const inside = a < lo && hi < b;
  const shift = m.resolved ? a - m.from : 2; // the `[` moves by the `~~` removed or added before it
  const keep = (q: number) => start + Math.min(Math.max(q - start, m.from + 1), m.to - 1) + shift;
  const caret = start + (m.resolved ? a + (m.to - m.from) : m.to + 4);
  return {
    from: start + p,
    to: start + body.length - s,
    insert: next.slice(p, next.length - s),
    selFrom: inside ? keep(sel.from) : caret,
    selTo: inside ? keep(sel.to) : caret,
  };
}
