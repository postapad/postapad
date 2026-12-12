// The editor interface. The app talks only to EditorAdapter, so the engine behind it (CodeMirror 6) can be swapped
// without touching commands, menus or the pane.
// Every formatting command is a pure function (formatting.ts / indent.ts) applied through applyEdit(), so any
// implementation produces byte-identical text for the same command.
import { EDITOR_MODES as MODES, type EditorModeSetting } from "@postapad/core";
import type { AiTextEdit } from "@postapad/core";
import type { FormatEdit } from "./formatting";
import type { LinkHit } from "./full/full-links";
import type { InlineSuggestion, SuggestionHost } from "./suggestion-extension";
import type { CollabBinder, CollabSession } from "./collab/types";

/**
 * "markdown" = plain Markdown source (syntax colouring only); "formatted" = live preview (semi-WYSIWYG: markers
 * show where the selection is); "full" = full WYSIWYG (every marker hidden whatever the selection). All three edit
 * the same stored text: a mode switch only changes what is drawn, never the document. The list is the shared
 * settings schema's (the mode is stored in the `editorMode` setting).
 */
export type EditorMode = EditorModeSetting;
export const EDITOR_MODES: readonly EditorMode[] = MODES;

export interface Selection {
  from: number;
  to: number;
}

export interface EditorAdapter {
  /** The document exactly as stored: what setValue received plus the user's edits, nothing else. */
  getValue(): string;
  /** Replace the whole document and reset undo history (document switch). */
  setValue(text: string): void;
  /**
   * The document as "\n"-separated lines: the text formatting commands work on. Offsets equal editor
   * positions (a line break counts as one, whatever bytes the document uses for it).
   */
  getLineView(): string;
  /** Main selection in line-view offsets (from <= to). */
  getSelection(): Selection;
  setSelection(from: number, to?: number): void;
  /**
   * Apply a command result computed on getLineView() as ONE undo step, select [selFrom, selTo) and focus.
   * Unchanged line breaks keep their exact bytes.
   */
  applyEdit(edit: FormatEdit): void;
  /**
   * Code mode Tab / Shift+Tab: indent or outdent every selected line by one level (CodeMirror's indentMore /
   * indentLess) instead of inserting spaces at the caret. One undo step.
   */
  indentLines(outdent: boolean): void;
  getMode(): EditorMode;
  /**
   * Whole-note code mode (frontmatter `code`): monospace, no Markdown decorations in any editor mode, and no
   * format or list commands. Display only: the text is never changed. Set it before or after setValue.
   */
  setCodeMode(on: boolean, language?: string | null): void;
  isCodeMode(): boolean;
  /** The language id of a code note (null: none, or not a code note). Highlighting only; never changes text. */
  getCodeLanguage(): string | null;
  /** Called after code mode or its language changed (the toolbar and badge follow it). Returns an unsubscribe function. */
  onCodeModeChange(cb: (on: boolean) => void): () => void;
  setMode(mode: EditorMode): void;
  /** Formatted mode: width of one list nesting level in em, or null for the whitespace as typed (display only). */
  setListIndent(em: number | null): void;
  /** Draw `$...$` / `$$...$$` as math (the mathRendering setting). Display only. */
  setMath(on: boolean): void;
  setReadOnly(readOnly: boolean): void;
  /** The editor refuses edits (a locked note, or a live session's policy). */
  isReadOnly(): boolean;
  /** The line-view offset under a screen point, or null when the point is not over the text. */
  posAtCoords(x: number, y: number): number | null;
  /**
   * Protect the start of the document (BOM + frontmatter): no edit may touch the first `prefix` characters of the
   * text as given to setValue ("" removes the protection). setValue clears it; call this after every setValue.
   * An edit that starts inside the prefix and reaches into the body (select all + type, paste over the boundary)
   * is applied to the body part only; an edit entirely inside the prefix is cancelled.
   */
  setLockedPrefix(prefix: string): void;
  /**
   * Replace the locked prefix by `prefix` (metadata changed in storage) and lock the new one. The body, the
   * selection relative to the body and the undo history of body edits are kept. Not an undo step.
   */
  replacePrefix(prefix: string): void;
  /**
   * Draw the locked prefix (frontmatter) or hide it. Hidden: the block is not shown, the caret and selection stay
   * in the body, and the text is unchanged. A change while an IME composition runs waits for its end.
   */
  setPrefixHidden(hidden: boolean): void;
  /** Defined labels (name + colour role) drawn as chips in Formatted mode. Display only: never changes the text. */
  setLabelDefs(defs: readonly { name: string; color: string }[]): void;
  /** Accessible name and placeholder text (they follow the UI language). */
  setLabels(label: string, placeholder: string): void;
  /**
   * The `[[` autocomplete list is open with notes to pick: Enter, Tab and the arrows belong to it, not to list
   * continuation or indent.
   */
  isLinkListOpen(): boolean;
  /** The note link drawn under a point (a right click on its chip), or null. */
  noteLinkAtPoint(x: number, y: number, target: Element): LinkHit | null;
  /**
   * Inline suggestions (not-yet-applied AI edits drawn as decorations; the text is unchanged until an accept). The
   * host decides what to show for the current text; null shows nothing.
   */
  setSuggestionHost(host: SuggestionHost | null): void;
  /** Ask the host again (its suggestions changed). Waits for the end of an IME composition. */
  refreshSuggestion(): void;
  /** The suggestion drawn now, or null. */
  shownSuggestion(): InlineSuggestion | null;
  /**
   * Apply edits whose offsets are into the stored text from `bodyStart` on, as ONE undo step through a normal
   * transaction, only when the stored text afterwards is exactly `expected`. False (nothing changed) otherwise, or
   * when the editor is read-only or an edit touches the locked prefix.
   */
  applyBodyEdits(bodyStart: number, edits: readonly AiTextEdit[], expected: string): boolean;
  /** Rebuild the decorations now (what a link points at changed), unless a composition is active. */
  refresh(): void;
  focus(): void;
  hasFocus(): boolean;
  /** An IME composition is in progress. */
  isComposing(): boolean;
  /**
   * Resolve once no composition is active: after `compositionend`, or after a blur/focus cycle when it does not
   * arrive within `timeoutMs` (default 300 ms). Commands call this before editing.
   */
  commitComposition(timeoutMs?: number): Promise<void>;
  /**
   * Live co-editing: bind the editor to a live note document. `binder` comes from the lazily loaded session code
   * (`collab/binding.ts` `collabBinder(doc)`), so the editor itself never loads the CRDT library. Bind only after
   * the document holds the note (the hub created it, or a guest finished its first sync): from then on the editor
   * shows exactly the document (prefix and body), its edits go to the document, remote edits are applied (never
   * during an IME composition), and undo/redo undo only this participant's changes. setValue() and destroy() end
   * the session; `detach()` ends it and gives the editor a fresh history.
   */
  attachCollab(binder: CollabBinder): CollabSession;
  /** A live session is bound (attachCollab): the editor shows the live document, not the binding's text. */
  hasCollab(): boolean;
  undo(): void;
  redo(): void;
  /** Called after every document change with the stored text. Returns an unsubscribe function. */
  onChange(cb: (value: string) => void): () => void;
  /** Called when the selection or the document changes (toolbar pressed state). */
  onSelectionChange(cb: () => void): () => void;
  onFocusChange(cb: (focused: boolean) => void): () => void;
  destroy(): void;
}
