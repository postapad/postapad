// Frontmatter protection for the editor state (DOM-free; unit-tested in Node).
import {
  Annotation,
  EditorSelection,
  Transaction,
  type ChangeSpec,
  type Text,
  type TransactionSpec,
} from "@codemirror/state";

/** Marks the programmatic prefix replacement (replacePrefix), the only change allowed inside the lock. */
export const prefixReplace = Annotation.define<boolean>();

/** A selection range that reaches from the prefix into the body starts at the body instead. */
function clampSelection(sel: EditorSelection, lock: number): EditorSelection | null {
  let changed = false as boolean;
  const ranges = sel.ranges.map((r) => {
    if (r.from >= lock || r.to < lock || r.from === r.to) return r;
    changed = true;
    return r.anchor <= r.head
      ? EditorSelection.range(lock, r.head)
      : EditorSelection.range(r.anchor, lock);
  });
  return changed ? EditorSelection.create(ranges, sel.mainIndex) : null;
}

/** Hidden prefix: no range may start or end inside it (the caret cannot enter the hidden block). */
function clampHidden(sel: EditorSelection, lock: number): EditorSelection | null {
  if (sel.ranges.every((r) => r.anchor >= lock && r.head >= lock)) return null;
  return EditorSelection.create(
    sel.ranges.map((r) => EditorSelection.range(Math.max(r.anchor, lock), Math.max(r.head, lock))),
    sel.mainIndex,
  );
}

/**
 * Frontmatter protection.
 * - A selection that starts inside [0, lock) and reaches the body (select all, a drag over the boundary) is
 *   clamped to the body, so typing, Delete or paste over it replace the body and never touch the prefix (and the
 *   browser's own DOM edit already matches the result; no IME or DOM resync problems). A selection entirely
 *   inside the prefix stays (it can be copied).
 * - A change entirely inside the prefix is dropped; a change that still starts inside and reaches into the body
 *   (commands, multi-cursor) is clamped to its body part. IME composition and undo/redo steps that would touch
 *   the prefix are cancelled whole (rewriting them would desynchronise the DOM or the history). A drop onto the
 *   prefix is moved to the body start.
 * - With `hidden` the prefix is not drawn: every selection is also kept at or after the body start, so the caret
 *   never sits inside the hidden block. The text itself is never changed by hiding.
 */
export function lockFilter(
  tr: Transaction,
  lock: number,
  hidden = false,
): Transaction | TransactionSpec | readonly TransactionSpec[] {
  if (lock === 0 || tr.annotation(prefixReplace)) return tr;
  if (!tr.docChanged) {
    const sel = tr.selection;
    const clamped = sel ? (hidden ? clampHidden(sel, lock) : clampSelection(sel, lock)) : null;
    return clamped ? [tr, { selection: clamped, sequential: true }] : tr;
  }
  let touches = false as boolean;
  tr.changes.iterChangedRanges((fromA) => {
    if (fromA < lock) touches = true;
  });
  if (!touches) {
    const clamped = hidden ? clampHidden(tr.newSelection, lock) : null;
    return clamped ? [tr, { selection: clamped, sequential: true }] : tr;
  }
  if (tr.isUserEvent("input.type.compose") || tr.isUserEvent("undo") || tr.isUserEvent("redo"))
    return [];
  const kept: { from: number; to: number; insert: Text }[] = [];
  // Text dropped onto the prefix (the hidden block, the top edge of the editor) lands at the body start. Dropping
  // it would lose a moved text: the drag's deletion in the body is kept.
  const drop = tr.isUserEvent("input.drop") || tr.isUserEvent("move.drop");
  let dropped = false as boolean;
  tr.changes.iterChanges((fromA, toA, _fromB, _toB, inserted) => {
    if (fromA >= lock) kept.push({ from: fromA, to: toA, insert: inserted });
    else if (toA > lock || (toA === lock && inserted.length > 0))
      kept.push({ from: lock, to: Math.max(lock, toA), insert: inserted });
    else if (drop && inserted.length > 0) {
      kept.push({ from: lock, to: lock, insert: inserted });
      dropped = true;
    }
  });
  const real = kept.filter((c) => c.from < c.to || c.insert.length > 0);
  if (real.length === 0) return [];
  const changes = tr.startState.changes(real as ChangeSpec[]);
  const cursors = real.map((c) => EditorSelection.cursor(changes.mapPos(c.to, 1)));
  const userEvent = tr.annotation(Transaction.userEvent);
  return {
    changes,
    selection: dropped
      ? EditorSelection.single(changes.mapPos(lock, -1), changes.mapPos(lock, 1))
      : EditorSelection.create(cursors),
    effects: tr.effects,
    scrollIntoView: tr.scrollIntoView,
    ...(userEvent ? { userEvent } : {}),
  };
}
