// The keydown handler shared by every editor instance (capture phase on the editor wrapper, so it runs before
// CodeMirror and also sees keys during an IME composition). Order: Tab -> format chords -> Enter list continuation.
// Everything else (including Ctrl/Cmd+/ for the shortcut help) falls through to CodeMirror and the app.
import { labelNamesInText } from "../labels/local";
import type { EditorAdapter } from "./adapter";
import {
  applyFormat,
  continueList,
  headingLevelEdit,
  INLINE_FORMATS,
  type FormatKind,
  type InlineFormat,
} from "./formatting";
import { formatExit } from "./full/edit-rules";
import { indentEdit } from "./indent";
import {
  TAB_SIZE,
  formatForKey,
  isImeKey,
  isIndentKey,
  isLinkChord,
  isPlainEnter,
  isResolveKey,
  labelSlotForKey,
} from "./keys";
import { labelNames } from "../labels/defs";
import { runLabelInsert, runLabelToggle } from "../labels/run";
import { runInsertLink } from "./links/app-links";
import { doneNow, stampNow } from "../labels/stamp";
import { getLabelDefs } from "../labels/store";
import { isFirefox } from "../commands/platform";

/** Run a formatting command: commit any IME composition first, then apply as one undo step. */
export async function runFormat(ed: EditorAdapter, kind: FormatKind): Promise<void> {
  if (ed.isCodeMode()) {
    ed.focus();
    return;
  } // a code note has no Markdown formatting
  if (ed.isComposing()) await ed.commitComposition();
  if (ed.getMode() === "full" && (INLINE_FORMATS as readonly string[]).includes(kind)) {
    // Full mode, caret at the end of bold / italic / strike text: the command moves the caret to the other side of
    // the hidden closing marker (past it turns the format off, back inside turns it on); the text is not changed.
    const exit = formatExit(ed.getLineView(), ed.getSelection(), kind as InlineFormat);
    if (exit !== null) {
      ed.setSelection(exit);
      ed.focus();
      return;
    }
  }
  const edit = applyFormat(ed.getLineView(), ed.getSelection(), kind, {
    at: stampNow(),
    doneAt: doneNow(),
    labelNames: labelNamesInText(ed.getLineView(), labelNames(getLabelDefs())),
  });
  if (edit) ed.applyEdit(edit);
  else ed.focus();
}

async function runIndent(ed: EditorAdapter, outdent: boolean): Promise<void> {
  if (ed.isComposing()) await ed.commitComposition();
  if (ed.isCodeMode()) {
    ed.indentLines(outdent); // source code: plain line indent, no list or quote rules
    return;
  }
  // Caret on a heading line: Tab / Shift+Tab change the heading level instead of indenting.
  const heading = headingLevelEdit(ed.getLineView(), ed.getSelection(), outdent);
  if (heading) {
    if (heading.edit) ed.applyEdit(heading.edit);
    return;
  }
  const edit = indentEdit(ed.getLineView(), ed.getSelection(), TAB_SIZE, outdent);
  if (edit) ed.applyEdit(edit);
}

const LIST_KEYS: ReadonlySet<string> = new Set(["Enter", "Tab", "ArrowUp", "ArrowDown"]);

export interface TypingKeyOptions {
  mac: () => boolean;
  readOnly: () => boolean;
}

/** A handler with its own "previous key was Escape" memory (Esc then Tab always leaves the editor). */
export function createTypingKeyHandler(
  opts: TypingKeyOptions,
): (e: KeyboardEvent, ed: EditorAdapter) => void {
  let afterEscape = false;
  return (e, ed) => {
    const wasEscape = afterEscape;
    afterEscape = e.key === "Escape";
    if (e.defaultPrevented || opts.readOnly()) return;

    // The `[[` list is open: Enter, Tab and the arrows pick or move in it (the editor's own handler runs next).
    if (ed.isLinkListOpen() && LIST_KEYS.has(e.key) && !isImeKey(e)) return;

    if (isIndentKey(e)) {
      if (wasEscape) return; // keyboard-trap escape hatch: the browser moves focus
      e.preventDefault();
      e.stopPropagation();
      void runIndent(ed, e.shiftKey);
      return;
    }

    const slot = labelSlotForKey(e, opts.mac());
    const resolve = slot === null && isResolveKey(e, opts.mac());
    const kind = slot === null && !resolve ? formatForKey(e, opts.mac()) : null;
    if (ed.isCodeMode()) {
      // Code mode: labels, format chords and list continuation do not exist (Enter is a plain newline, Tab
      // still indents). The chords are still swallowed so the browser's own Ctrl+B/I/E do not run instead.
      // Mod+K is left to the command palette there.
      if (slot !== null || resolve || (kind && kind !== "link")) {
        e.preventDefault();
        e.stopPropagation();
      }
      return;
    }

    if (slot !== null) {
      e.preventDefault();
      e.stopPropagation();
      void runLabelInsert(ed, slot);
      return;
    }

    if (resolve) {
      e.preventDefault();
      e.stopPropagation();
      void runLabelToggle(ed);
      return;
    }

    if (isLinkChord(e, opts.mac(), isFirefox())) {
      e.preventDefault();
      e.stopPropagation();
      void runInsertLink(ed);
      return;
    }

    if (kind) {
      // preventDefault also stops the browser's own Ctrl+B/I/E.
      e.preventDefault();
      e.stopPropagation();
      void runFormat(ed, kind);
      return;
    }

    if (isPlainEnter(e) && !ed.isComposing()) {
      const edit = continueList(ed.getLineView(), ed.getSelection());
      if (!edit) return; // CodeMirror inserts a plain newline
      e.preventDefault();
      e.stopPropagation();
      ed.applyEdit(edit);
    }
  };
}
