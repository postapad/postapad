// The full-mode edit rules (edit-rules.ts, docs/FORMAT.md "Full-mode editing") applied to a CodeMirror editor.
// Loaded with the full-mode view only (cm-editor.ts mode compartment), never in Markdown or Formatted mode.
//
// IME rule: no rule runs while that editor's composition is active (its own flag, or CodeMirror's), nor on a
// composition transaction. A composition is inserted exactly where the caret is; E-1 has placed the caret before
// the composition started.
//
// Cost: the rules read the hidden ranges from the full-mode view's own decorations near the edit, and E-6 parses
// its candidate texts incrementally from the editor's syntax tree, so a keystroke in a long note stays cheap.
import {
  EditorSelection,
  EditorState,
  Prec,
  StateEffect,
  StateField,
  Transaction,
  type Extension,
  type TransactionSpec,
} from "@codemirror/state";
import { EditorView, keymap } from "@codemirror/view";
import { ensureSyntaxTree } from "@codemirror/language";
import type { Tree } from "@lezer/common";
import { focusEffect, type PreviewCtx } from "../cm-extensions";
import { remoteEdit } from "../collab/types";
import { isolateHistory } from "@codemirror/commands";
import {
  autoClosers,
  fenceDecided,
  fencePending,
  fenceTyping,
  type FencePending,
} from "../fence-typing";
import { viewText } from "../doc-text";
import type { FullValue } from "./full-extension";
import { clipLinkDeletions } from "../links/link-atomic";
import { LinkTitleWidget } from "../links/link-widget";
import {
  adjustDeletion,
  backspaceBlockPrefix,
  caretTarget,
  deleteTarget,
  escapeRun,
  typedClosingFence,
  typedInsert,
  type PendingMarker,
  type Span,
  type TextChange,
} from "./edit-rules";

type FullField = StateField<FullValue>;

const treeOf = (state: EditorState): Tree | undefined =>
  ensureSyntaxTree(state, state.doc.length, 50) ?? undefined;

/**
 * Ranges of [from, to] that full mode hides or replaces by an inline widget (bullet, checkbox), one per element,
 * as its view draws them (table widgets excluded).
 */
export function hiddenRanges(
  state: EditorState,
  field: FullField,
  from = 0,
  to = state.doc.length,
): Span[] {
  const out: Span[] = [];
  state.field(field, false)?.deco.between(from, to, (f, t, d) => {
    if (d.point && t > f && (d.spec as { block?: boolean }).block !== true)
      out.push({ from: f, to: t });
  });
  return out;
}

const lineRange = (state: EditorState, pos: number) => state.doc.lineAt(pos);

const setPending = StateEffect.define<PendingMarker | null>();

/** A line-start marker typed as is; the next typed character decides on it (E-6). */
const pendingField = StateField.define<PendingMarker | null>({
  create: () => null,
  update(v, tr) {
    for (const e of tr.effects) if (e.is(setPending)) return e.value;
    return v && (tr.docChanged || tr.selection) ? null : v;
  },
});

/** E-1: a selection-only move that lands next to a hidden closing marker is put on the documented side. */
export function caretSideFilter(composing: () => boolean): Extension {
  return EditorState.transactionFilter.of((tr) => {
    if (composing() || tr.docChanged || !tr.selection) return tr;
    const sel = tr.newSelection;
    if (sel.ranges.length > 1 || !sel.main.empty) return tr;
    const start = tr.startState;
    const head = sel.main.head;
    const target = caretTarget(viewText(start), head, start.selection.main.head, treeOf(start));
    if (target === head) return tr;
    return [tr, { selection: EditorSelection.cursor(target), sequential: true }];
  });
}

/** E-3: user deletions keep hidden markers paired and drop emptied elements' markers. */
export function deletionFilter(composing: () => boolean, field: FullField): Extension {
  return EditorState.transactionFilter.of((tr) => {
    if (!tr.docChanged || composing() || tr.isUserEvent("input.type.compose")) return tr;
    const user =
      tr.isUserEvent("delete") || (tr.isUserEvent("input") && !tr.isUserEvent("input.format"));
    if (!user || tr.startState.selection.ranges.length > 1) return tr;
    const changes: TextChange[] = [];
    let deletes = false as boolean;
    tr.changes.iterChanges((fromA, toA, _fromB, _toB, inserted) => {
      changes.push({ from: fromA, to: toA, insert: inserted.toString() });
      if (toA > fromA) deletes = true;
    });
    if (!deletes) return tr;
    const start = tr.startState;
    const isHidden = (r: Span) =>
      hiddenRanges(start, field, r.from, r.to).some((h) => h.from <= r.from && h.to >= r.to);
    const adjusted = adjustDeletion(viewText(start), changes, isHidden, treeOf(start));
    if (!adjusted) return tr;
    const set = start.changes(adjusted);
    // The caret goes where the main edit happened (after its typed text).
    const main = start.selection.main;
    const typed = adjusted.find((c) => c.insert && c.to >= main.from && c.from <= main.to);
    const at = typed ? set.mapPos(typed.from, 1) : set.mapPos(main.from, -1);
    return {
      changes: set,
      selection: EditorSelection.cursor(at),
      scrollIntoView: tr.scrollIntoView,
      annotations: [Transaction.userEvent.of(tr.annotation(Transaction.userEvent) ?? "delete")],
    };
  });
}

/**
 * A user deletion never takes the hidden `[[ID|` or `]]` of a note link without the link (see links/link-atomic.ts).
 * Runs before E-3, which does not know note links.
 */
export function linkDeletionFilter(composing: () => boolean, field: FullField): Extension {
  return EditorState.transactionFilter.of((tr) => {
    if (!tr.docChanged || composing() || tr.isUserEvent("input.type.compose")) return tr;
    const user =
      tr.isUserEvent("delete") ||
      tr.isUserEvent("input.type") ||
      tr.isUserEvent("input.drop") ||
      tr.isUserEvent("input.paste");
    if (!user || tr.startState.selection.ranges.length > 1) return tr;
    const changes: TextChange[] = [];
    tr.changes.iterChanges((fromA, toA, _fromB, _toB, inserted) => {
      changes.push({ from: fromA, to: toA, insert: inserted.toString() });
    });
    if (!changes.some((c) => c.to > c.from)) return tr;
    const start = tr.startState;
    const isHidden = (r: Span) =>
      hiddenRanges(start, field, r.from, r.to).some((h) => h.from <= r.from && h.to >= r.to);
    const adjusted = clipLinkDeletions(viewText(start), changes, isHidden);
    if (!adjusted) return tr;
    const set = start.changes(adjusted);
    const main = start.selection.main;
    const typed = adjusted.find((c) => c.insert !== "");
    return {
      changes: set,
      selection: typed
        ? EditorSelection.cursor(set.mapPos(typed.from, 1))
        : EditorSelection.cursor(set.mapPos(main.head, -1)),
      scrollIntoView: tr.scrollIntoView,
      annotations: [Transaction.userEvent.of(tr.annotation(Transaction.userEvent) ?? "delete")],
    };
  });
}

/** Backspace (E-2, then E-3) or Delete (E-3) in full mode; null = the usual key. */
export function deleteKeySpec(
  state: EditorState,
  forward: boolean,
  field: FullField,
): TransactionSpec | null {
  const sel = state.selection;
  if (state.readOnly || sel.ranges.length > 1 || !sel.main.empty) return null;
  const text = viewText(state);
  const pos = sel.main.head;
  // A link drawn as its target's title is one unit: the key next to it removes the whole link.
  let chip = null as Span | null;
  state.field(field, false)?.deco.between(pos - 1, pos + 1, (f, t, d) => {
    if (
      (d.spec as { widget?: unknown }).widget instanceof LinkTitleWidget &&
      (forward ? f === pos : t === pos)
    )
      chip = { from: f, to: t };
  });
  if (chip)
    return {
      changes: { from: chip.from, to: chip.to, insert: "" },
      userEvent: forward ? "delete.forward" : "delete.backward",
      scrollIntoView: true,
    };
  const line = lineRange(state, pos);
  const hidden = hiddenRanges(state, field, line.from, line.to);
  if (!forward) {
    const prefix = backspaceBlockPrefix(text, pos, hidden, treeOf(state));
    if (prefix)
      return {
        changes: prefix,
        selection: EditorSelection.cursor(prefix.from),
        userEvent: "delete.backward",
        scrollIntoView: true,
      };
  }
  const target = deleteTarget(text, pos, forward, hidden);
  if (!target) return null;
  if (target.from === target.to) return {}; // nothing to delete: swallow the key
  // The caret keeps its side of the hidden markers (it is mapped through the deletion).
  return {
    changes: target,
    userEvent: forward ? "delete.forward" : "delete.backward",
    scrollIntoView: true,
  };
}

/** What typing `text` over [from, to) dispatches in full mode (E-6); null = CodeMirror's own insertion. */
export function typedSpec(
  state: EditorState,
  from: number,
  to: number,
  text: string,
): TransactionSpec | null {
  if (state.readOnly || state.selection.ranges.length > 1) return null;
  const view = viewText(state);
  const close = typedClosingFence(view, from, to, text, autoClosers(state));
  if (close)
    return {
      changes: close.changes,
      selection: EditorSelection.cursor(close.cursor),
      annotations: isolateHistory.of("full"), // one undo step brings the typed run back
      userEvent: "input.format.fence",
      scrollIntoView: true,
    };
  const fence = fencePending(state);
  const pending: PendingMarker | null = fence
    ? {
        at: fence.runFrom,
        end: state.selection.main.head,
        kind: "fence",
        run: { from: fence.runFrom, to: fence.runTo, ch: fence.ch },
      }
    : (state.field(pendingField, false) ?? null);
  const r = typedInsert(view, from, to, text, pending, treeOf(state));
  if (!r) return null;
  return {
    changes: r.changes,
    selection: EditorSelection.cursor(r.cursor),
    effects: setPending.of(r.pending?.kind === "fence" ? null : r.pending), // a fence: fence-typing.ts
    userEvent: "input.type",
    scrollIntoView: true,
  };
}

/** The run of a pending fence in `state`, if it is still there. */
function pendingRun(state: EditorState, p: FencePending): Span | null {
  const run = state.doc.sliceString(p.runFrom, p.runTo);
  return run.length === p.runTo - p.runFrom && run === p.ch.repeat(run.length)
    ? { from: p.runFrom, to: p.runTo }
    : null;
}

/**
 * Rich text: a pending opening fence that is left undecided (the caret leaves its line, the editor loses focus,
 * the mode changes) has its whole run escaped, so it reads as backticks and no part of it pairs later. Enter
 * decides it (it stays a fence). Never during a composition.
 */
export function fenceLeaveFilter(composing: () => boolean, field: FullField): Extension {
  return EditorState.transactionFilter.of((tr) => {
    const p = fencePending(tr.startState);
    if (!p || composing() || tr.isUserEvent("input.type.compose") || fenceDecided(tr, p)) return tr;
    // A change from the live session (another participant, session undo) is never extended here: the escape would
    // exist only in this editor and never reach the shared document.
    if (tr.annotation(remoteEdit)) return tr;
    const lost = tr.effects.some((e) => e.is(focusEffect) && !e.value);
    const modeOff = tr.reconfigured && tr.state.field(field, false) === undefined;
    // Only this user's own edits and caret moves, a focus loss or a mode change decide the fence.
    if (!lost && !modeOff && !tr.annotation(Transaction.userEvent)) return tr;
    if (!lost && !modeOff && fencePending(tr.state)) return tr;
    // Still on the line (it is no longer a fence: Backspace, undo): nothing to decide.
    const line = tr.changes.mapPos(p.line, -1);
    if (!lost && !modeOff && tr.state.doc.lineAt(tr.state.selection.main.head).from === line)
      return tr;
    const mapped = {
      ...p,
      runFrom: tr.changes.mapPos(p.runFrom, 1),
      runTo: tr.changes.mapPos(p.runTo, -1),
    };
    const run = pendingRun(tr.state, mapped);
    if (!run) return tr;
    return [tr, { changes: escapeRun(run.from, run.to), sequential: true }];
  });
}

/** Esc on a pending opening fence leaves it undecided: its run is escaped (Rich text). */
export function fenceEscapeSpec(state: EditorState): TransactionSpec | null {
  const p = fencePending(state);
  if (!p || state.readOnly) return null;
  const run = pendingRun(state, p);
  if (!run) return null;
  const changes = state.changes(escapeRun(run.from, run.to));
  return {
    changes,
    selection: state.selection.map(changes, 1),
    userEvent: "input.type",
  };
}

/**
 * The edit rules for one editor: `ctx.composing` is that editor's composition flag and `field` its full-mode view
 * (cm-editor.ts), so no rule runs during its IME composition and the rules see exactly what it hides.
 */
export function fullEditRules(ctx: PreviewCtx, field: FullField): Extension {
  const composing = () => ctx.composing;
  const key = (forward: boolean) => (view: EditorView) => {
    if (view.composing || ctx.composing) return false;
    const spec = deleteKeySpec(view.state, forward, field);
    if (!spec) return false;
    if (spec.changes) view.dispatch(spec);
    return true;
  };
  return [
    pendingField,
    fenceTyping,
    fenceLeaveFilter(composing, field),
    caretSideFilter(composing),
    linkDeletionFilter(composing, field),
    deletionFilter(composing, field),
    // Before the editor's own Backspace / Delete (base keymap).
    Prec.high(
      keymap.of([
        { key: "Backspace", run: key(false) },
        { key: "Delete", run: key(true) },
        {
          key: "Escape",
          run: (view) => {
            if (view.composing || ctx.composing) return false;
            const spec = fenceEscapeSpec(view.state);
            if (spec) view.dispatch(spec);
            return false; // Esc keeps its other meanings
          },
        },
      ]),
    ),
    EditorView.inputHandler.of((view, from, to, text) => {
      if (view.composing || ctx.composing) return false;
      const spec = typedSpec(view.state, from, to, text);
      if (!spec) return false;
      view.dispatch(spec);
      return true;
    }),
  ];
}
