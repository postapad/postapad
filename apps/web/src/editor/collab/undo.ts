// Undo in a live session (docs/SYNC.md section 11). No CRDT library here (the editor imports this file).
//
// In a session the editor's own history is switched off and Ctrl/Cmd+Z, redo and the browser's undo/redo input
// events go to the session's undo manager, which undoes only this participant's changes (never a co-editor's).
// Undo steps are grouped the way people expect (a run of typing, a run of deletes, one command) by rules on the
// transactions themselves, never by how much time passed between them: `UndoGrouping` decides where a new step
// starts and the binding tells the undo manager (stopCapturing) at exactly those points.
import { isolateHistory, redo, undo } from "@codemirror/commands";
import { Facet, Prec, type ChangeDesc, type Extension, type Transaction } from "@codemirror/state";
import { EditorView, keymap } from "@codemirror/view";

export interface UndoHandler {
  undo(): boolean;
  redo(): boolean;
}

/** The session's undo handler while a session is bound, else none (the editor history is used). */
export const sessionUndo = Facet.define<UndoHandler, UndoHandler | null>({
  combine: (values) => values[0] ?? null,
});

/** Undo or redo in `view`: through the session when one is bound, else through the editor history. */
export function undoView(view: EditorView, isRedo = false): boolean {
  const handler = view.state.facet(sessionUndo);
  if (handler) return isRedo ? handler.redo() : handler.undo();
  return isRedo ? redo(view) : undo(view);
}

/** Replaces the editor history while a session is bound: keys and the browser's history input events. */
export function sessionUndoExtension(handler: UndoHandler): Extension {
  return [
    sessionUndo.of(handler),
    Prec.high(
      keymap.of([
        { key: "Mod-z", run: () => handler.undo(), preventDefault: true },
        { key: "Mod-y", mac: "Mod-Shift-z", run: () => handler.redo(), preventDefault: true },
        { key: "Mod-Shift-z", run: () => handler.redo(), preventDefault: true },
      ]),
    ),
    EditorView.domEventHandlers({
      beforeinput(e) {
        const isUndo = e.inputType === "historyUndo";
        if (!isUndo && e.inputType !== "historyRedo") return false;
        e.preventDefault();
        if (isUndo) handler.undo();
        else handler.redo();
        return true;
      },
    }),
  ];
}

type Kind = "type" | "delete" | "other";

/**
 * Where undo steps begin, decided from the transactions alone (no clock):
 * - typing (`input.type*`, IME composition included) joins the previous typing when it continues where that
 *   ended; deleting (`delete*`) likewise joins the previous deleting;
 * - anything else (paste, drop, Enter, a formatting command, a programmatic edit) is a step of its own;
 * - `isolateHistory` is honoured ("before" / "after" / "full");
 * - after an undo or redo, the next change starts a new step.
 * Remote changes in between move the join point with them, so a co-editor typing elsewhere does not split a run.
 */
export class UndoGrouping {
  private last: { kind: Kind; pos: number; closed: boolean } | null = null;

  /** Call for every local transaction that changes the body, in order. True: it starts a new undo step. */
  next(tr: Transaction): boolean {
    const kind: Kind = tr.isUserEvent("input.type")
      ? "type"
      : tr.isUserEvent("delete")
        ? "delete"
        : "other";
    const iso = tr.annotation(isolateHistory);
    const prev = this.last;
    let touches = false;
    let end = 0;
    tr.changes.iterChanges((fromA, toA, fromB, toB) => {
      if (prev && fromA <= prev.pos && prev.pos <= toA) touches = true;
      end = kind === "delete" ? fromB : toB;
    });
    const fresh =
      prev === null ||
      prev.closed ||
      kind === "other" ||
      prev.kind !== kind ||
      iso === "before" ||
      iso === "full" ||
      !touches;
    this.last = { kind, pos: end, closed: kind === "other" || iso === "after" || iso === "full" };
    return fresh;
  }

  /** A change that is not this participant's (remote, prefix) moved the text. */
  map(changes: ChangeDesc): void {
    if (this.last) this.last = { ...this.last, pos: changes.mapPos(this.last.pos, -1) };
  }

  /** The next change starts a new step (after undo / redo, a metadata action). */
  reset(): void {
    this.last = null;
  }
}
