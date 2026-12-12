// Typing a code fence in any mode (docs/FORMAT.md §2.4 E-5, E-6, E-7): the CodeMirror side of fences.ts.
//
//   * fencePendingField: the user has just typed the run of an opening fence (```, ~~~) on a line that had none,
//     and the caret is still on that line (its info string may follow). While it is set the Formatted and Rich text
//     decorations are only mapped, never rebuilt, so an unclosed fence does not flash the rest of the note as code.
//   * Enter at the end of that line (a plain line break, as an IME commit delivers it after compositionend) becomes
//     the fence-closing edit of fences.ts, the same bytes as the Enter key command (continueList).
//   * autoCloseField: closing fences inserted by that edit (line starts, mapped through changes), for E-7.
//
// Correctness never depends on timing: everything is derived from the transactions themselves.
import {
  EditorSelection,
  EditorState,
  MapMode,
  StateField,
  type Extension,
  type Transaction,
} from "@codemirror/state";
import { isolateHistory } from "@codemirror/commands";
import { editToChanges } from "./doc-text";
import { fenceBlockAt, fenceCloseEdit, fenceOpenOf } from "./fences";

/** An opening fence being typed: its run [runFrom, runTo) on the line starting at `line`. */
export interface FencePending {
  line: number;
  runFrom: number;
  runTo: number;
  ch: "`" | "~";
}

/** Lines of the document up to the end of the line at `pos` ("\n" between lines). */
const linesTo = (state: EditorState, pos: number) =>
  state.doc.sliceString(0, state.doc.lineAt(pos).to, "\n").split("\n");

/** The opening fence on the line at `pos`, when that line opens a block (not inside another one). */
function openerAt(state: EditorState, pos: number): FencePending | null {
  const line = state.doc.lineAt(pos);
  const f = fenceOpenOf(line.text);
  if (!f) return null;
  const lines = linesTo(state, pos);
  if (!fenceBlockAt(lines, lines.length - 1)) return null;
  const runFrom = line.from + f.runAt;
  return { line: line.from, runFrom, runTo: runFrom + f.len, ch: f.ch };
}

/** The single inserted text of `tr` and where it went, or null (several changes, or a deletion). */
function singleInsert(tr: Transaction): { at: number; text: string } | null {
  let out: { at: number; text: string } | null = null;
  let n = 0;
  tr.changes.iterChanges((fromA, toA, _fromB, _toB, inserted) => {
    n++;
    if (toA === fromA) out = { at: fromA, text: inserted.toString() };
  });
  return n === 1 ? out : null;
}

/** Enter (a line break inserted at the end of the pending line) decides the pending fence: it stays a fence. */
export function fenceDecided(tr: Transaction, p: FencePending): boolean {
  const ins = singleInsert(tr);
  return !!ins && ins.text.startsWith("\n") && ins.at === tr.startState.doc.lineAt(p.line).to;
}

function nextPending(v: FencePending | null, tr: Transaction): FencePending | null {
  const sel = tr.state.selection;
  if (sel.ranges.length > 1) return null;
  const head = sel.main.head;
  if (v) {
    if (!tr.docChanged) return tr.state.doc.lineAt(head).from === v.line ? v : null;
    const line = tr.changes.mapPos(v.line, -1, MapMode.TrackDel);
    const runFrom = tr.changes.mapPos(v.runFrom, 1, MapMode.TrackDel);
    if (line === null || runFrom === null || tr.state.doc.lineAt(head).from !== line) return null;
    const o = openerAt(tr.state, head);
    return o?.runFrom === runFrom && o.ch === v.ch ? o : null;
  }
  // A new one: one typed fence character completes a run of 3 on a line that was not an opening fence.
  if (!tr.docChanged || !tr.isUserEvent("input.type") || !sel.main.empty) return null;
  const ins = singleInsert(tr);
  if (ins?.text !== "`" && ins?.text !== "~") return null;
  const line = tr.state.doc.lineAt(head);
  if (head !== line.to || ins.at + 1 !== head) return null;
  const o = openerAt(tr.state, head);
  if (o?.runTo !== head || o.runTo - o.runFrom !== 3) return null;
  return o;
}

export const fencePendingField = StateField.define<FencePending | null>({
  create: () => null,
  update: (v, tr) => nextPending(v, tr),
});

/** The pending opening fence of `state`, if any. */
export const fencePending = (state: EditorState): FencePending | null =>
  state.field(fencePendingField, false) ?? null;

/**
 * Whether a decoration field should only map its decorations through `tr` (a fence is pending), and whether it
 * must rebuild them although nothing else changed (the pending fence was just decided).
 */
export function fenceFreeze(tr: Transaction): { map: boolean; rebuild: boolean } {
  const now = fencePending(tr.state);
  return { map: !!now, rebuild: !now && !!fencePending(tr.startState) };
}

/** Line starts of the closing fences inserted by the Enter edit (E-7 knows them). */
export const autoCloseField = StateField.define<readonly number[]>({
  create: () => [],
  update(v, tr) {
    if (!tr.docChanged) return v;
    const out: number[] = [];
    for (const p of v) {
      const m = tr.changes.mapPos(p, 1, MapMode.TrackDel);
      if (m !== null) out.push(m);
    }
    const ins = singleInsert(tr);
    if (ins && ins.text.startsWith("\n") && /[`~]$/.test(ins.text)) {
      const text = tr.startState.doc.sliceString(0, tr.startState.doc.length, "\n");
      const edit = fenceCloseEdit(text, { from: ins.at, to: ins.at });
      if (edit?.insert === ins.text) out.push(ins.at + ins.text.lastIndexOf("\n") + 1);
    }
    return out;
  },
});

/** Closing fences that Enter inserted, as line starts. */
export const autoClosers = (state: EditorState): readonly number[] =>
  state.field(autoCloseField, false) ?? [];

/**
 * A plain line break at the end of a pending opening fence (an IME commits its text, then the line break arrives
 * as ordinary input) closes the fence like the Enter command. Never during a composition.
 */
const enterFilter = EditorState.transactionFilter.of((tr) => {
  const p = fencePending(tr.startState);
  if (!p || !tr.docChanged || !tr.isUserEvent("input")) return tr;
  if (
    tr.isUserEvent("input.type.compose") ||
    tr.isUserEvent("input.paste") ||
    tr.isUserEvent("input.drop") ||
    tr.isUserEvent("input.format")
  )
    return tr;
  const ins = singleInsert(tr);
  if (ins?.text !== "\n" || !fenceDecided(tr, p)) return tr;
  const start = tr.startState;
  if (start.selection.ranges.length > 1 || start.selection.main.head !== ins.at) return tr;
  const edit = fenceCloseEdit(start.doc.sliceString(0, start.doc.length, "\n"), {
    from: ins.at,
    to: ins.at,
  });
  if (!edit) return tr;
  return {
    changes: editToChanges(start, edit),
    selection: EditorSelection.cursor(edit.selFrom),
    annotations: isolateHistory.of("full"),
    userEvent: "input",
    scrollIntoView: true,
  };
});

/** Fence typing for every Markdown mode (not code notes). One shared instance, so a mode switch keeps the state. */
export const fenceTyping: Extension = [fencePendingField, autoCloseField, enterFilter];
