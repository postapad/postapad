// CodeMirror 6 behind the EditorAdapter interface. One instance serves every mode: "Markdown" (source with syntax
// classes), "Formatted" (live preview) and "Full" (full WYSIWYG, full/), switched by reconfiguring a compartment,
// so a mode switch never touches the document.
//
// Data safety: the state keeps the exact ending of every line break beside the document (doc-text.ts), getValue()
// joins the lines with them, and every programmatic edit goes through editToChanges(), so the stored text changes
// only by the user's edit and new lines take the line ending of the region they are typed in.
// IME: decorations are mapped (not rebuilt) while composing (one composition flag per instance, shared by the
// Formatted and Full fields); commands and mode switches wait for commitComposition() first.
import { dateChipExtension } from "./date-chip-extension";
import { maybe } from "../optional-env";
import "./cm-styles"; // before any EditorView exists: CodeMirror CSS via constructable stylesheets (CSP)
import { Compartment, EditorSelection, EditorState, Transaction } from "@codemirror/state";
import { parseNote } from "@postapad/core";
import {
  EditorView,
  highlightActiveLine,
  highlightSpecialChars,
  placeholder,
  type DecorationSet,
} from "@codemirror/view";
import { history, indentLess, indentMore, isolateHistory } from "@codemirror/commands";
import type { EditorAdapter, EditorMode, Selection } from "./adapter";
import type { CollabBinder, CollabHost, CollabListener, CollabSession } from "./collab/types";
import { sessionUndoExtension, undoView } from "./collab/undo";
import { isLinkUrl, linkEdit, type FormatEdit } from "./formatting";
import {
  baseExtensions,
  markdownLanguage,
  markdownLanguageNoMath,
  focusEffect,
  labelDefsOf,
  pointerFocusGate,
  pointerSelectGate,
  labelsExtension,
  previewField,
  previewOptionsExtension,
  setPreviewOptionsEffect,
  refreshEffect,
  setLabelsEffect,
  type PreviewCtx,
} from "./cm-extensions";
import type { LabelStyle } from "./live-preview";
import { labelResolveButton } from "../labels/resolve-button";
import { pasteLabelsExtension } from "../labels/paste-extension";
import { runLabelToggle } from "../labels/run";
import { lockFilter, prefixReplace } from "./prefix-lock";
import { hiddenPrefixField, setHiddenPrefix } from "./hidden-prefix";
import {
  codeHighlight,
  codeHighlightRefresh,
  codeNoteExtension,
  setCodeNoteEffect,
} from "./code-highlight-extension";
import {
  docText,
  documentFor,
  editToChanges,
  replaceExact,
  toLineView,
  viewText,
} from "./doc-text";
import { fullModeExtensions, fullModeField } from "./full/full-extension";
import { chipObjects, isEditingChip } from "./chip-objects";
import { linkClicks, type OpenLink } from "./links/link-clicks";
import { linkChipClipboard } from "./links/link-clipboard";
import { linkSelectionSnap } from "./links/link-select";
import type { LinkHit } from "./full/full-links";
import { linkHitAtPoint } from "./links/link-point";
import {
  noteLinkComplete,
  type NoteLinkComplete,
  type NoteLinkCompleteOptions,
} from "./links/autocomplete";
import { fullEditRules } from "./full/edit-rules-extension";
import { fenceTyping } from "./fence-typing";
import { TABLE_CELL_CLASS, TABLE_WRAP_CLASS } from "./full/table-widget";
import { embedExtensions } from "./embed/embed-extension";
import { appEmbedHost } from "./embed/embed-host";
import { nestedNoteEditor, noteEmbedExtensions } from "./note-embed/note-embed-extension";
import { inInnerEditor } from "./note-embed/inline-edit";
import { sectionBounds, sectionExtension } from "./note-embed/section-range";
import { EMBED_CLASS } from "./embed/embed-widget";
import {
  refreshSuggestionEffect,
  shownSuggestion,
  storedToPos,
  suggestionExtension,
  suggestionTransaction,
  type InlineSuggestion,
  type SuggestionHost,
} from "./suggestion-extension";
import type { AiTextEdit } from "@postapad/core";

export interface CmEditorOptions {
  label: string;
  placeholder: string;
  mode: EditorMode;
  /** keydown in the capture phase on the editor wrapper (runs before CodeMirror, also during composition). */
  onKeyDown?: (e: KeyboardEvent, editor: CmEditor) => void;
  /**
   * A link was Ctrl/Cmd+clicked, a note-link chip double-clicked or its "Open" button pressed (the app opens the note
   * or the outside page).
   */
  onOpenLink?: OpenLink;
  /** A note-link chip was middle-clicked, Ctrl/Cmd+Alt+clicked or picked "Open in new window" (a note window). */
  onOpenLinkInWindow?: OpenLink;
  /** The text of the "Open" button beside a selected note-link chip (UI language). */
  openLinkLabel?: () => string;
  /** The platform uses Cmd (not Ctrl) as the command key. */
  isMac?: () => boolean;
  /** `[[` autocomplete: the app's notes. Without it there is no autocomplete. */
  linkComplete?: NoteLinkCompleteOptions;
  /**
   * An editor drawn inside a note embed of another editor ("edit inline"): its own note embeds stay read-only boxes.
   */
  nested?: boolean;
}

const COMPOSITION_FALLBACK_MS = 300;
const LF = "\n";

/** The text node and offset under a point, from the layout (older WebKit has only caretRangeFromPoint). */
function caretAt(doc: Document, x: number, y: number): { node: Node; offset: number } | null {
  // Typed loosely on purpose: browsers lack one or the other.
  const d = doc as unknown as {
    caretPositionFromPoint?: (x: number, y: number) => { offsetNode: Node; offset: number } | null;
    caretRangeFromPoint?: (x: number, y: number) => Range | null;
  };
  const c = d.caretPositionFromPoint?.(x, y);
  if (c) return { node: c.offsetNode, offset: c.offset };
  const r = d.caretRangeFromPoint?.(x, y);
  return r ? { node: r.startContainer, offset: r.startOffset } : null;
}

/**
 * End of the block hidden for `prefix` (its line view `view`); 0 = nothing to hide: no frontmatter (a BOM alone
 * shares its line with the body) or one that is not valid YAML (shown as text, FORMAT.md section 3.2).
 */
function hideEnd(prefix: string, view: string): number {
  if (view.length === 0) return 0;
  const note = parseNote(prefix);
  if (note.source.frontmatter === null || note.metadata.state === "invalid") return 0;
  return view.endsWith(LF) ? view.length - 1 : view.length;
}

const inTableCell = (el: EventTarget | null): boolean =>
  el instanceof Element && el.closest(`.${TABLE_CELL_CLASS}, .${TABLE_WRAP_CLASS}`) !== null;
/** Inside an embed box: keys there belong to the box's own editor (embed/embed-widget.ts). */
const inEmbed = (el: EventTarget | null): boolean =>
  el instanceof Element && el.closest(`.${EMBED_CLASS}`) !== null;

export class CmEditor implements EditorAdapter {
  readonly view: EditorView;
  private readonly ctx: PreviewCtx = { composing: false };
  /** A click into the unfocused editor reports the focus to the decorations on release (see pointerFocusGate). */
  private readonly pointerFocus = pointerFocusGate();
  private readonly preview;
  private readonly full;
  private readonly editRules;
  private readonly complete: NoteLinkComplete | null;
  private readonly modeComp = new Compartment();
  private readonly readOnlyComp = new Compartment();
  private readonly labelComp = new Compartment();
  /** The editor history, or the session undo while a live session is bound (collab/). */
  private readonly historyComp = new Compartment();
  /** An inner editor showing one section of its note (setSection). */
  private readonly sectionComp = new Compartment();
  private section: string | null = null;
  private collab: CollabSession | null = null;
  private collabListener: CollabListener | null = null;
  /** Waits COMPOSITION_FALLBACK_MS after the editor lost focus (or the page was hidden) in the middle of a composition. */
  private blurTimer: ReturnType<typeof setTimeout> | null = null;
  /**
   * The live session was released from a composition whose `compositionend` never came (see releaseStuckComposition).
   * Until the next compositionstart, compositionend or focused compositionupdate the session treats the editor as not
   * composing, even if the browser or CodeMirror still reports a composition.
   */
  private compositionReleased = false;
  /** Read-only by the live session's policy, apart from `readOnly` (the note binding's reasons). */
  private policyReadOnly = false;
  private readonly resolveButton = labelResolveButton({
    composing: () => this.ctx.composing || maybe(this).view?.composing === true,
    run: () => void runLabelToggle(this),
  });
  private mode: EditorMode;
  private codeMode = false;
  private codeLanguage: string | null = null;
  private readOnly = false;
  private labelDefs: readonly LabelStyle[] = [];
  /** Formatted mode: width per list level in em, or null for the whitespace as typed. */
  private listIndent: number | null = null;
  private math = true;
  private readonly langComp = new Compartment();
  private destroyed = false;
  private suggestionHost: SuggestionHost | null = null;
  private readonly changeCbs = new Set<(v: string) => void>();
  private readonly selCbs = new Set<() => void>();
  private readonly focusCbs = new Set<(f: boolean) => void>();
  private readonly codeCbs = new Set<(on: boolean) => void>();
  private readonly cleanup: (() => void)[] = [];

  constructor(
    parent: HTMLElement,
    private readonly opts: CmEditorOptions,
  ) {
    this.mode = opts.mode;
    this.preview = previewField(this.ctx);
    this.full = fullModeField(this.ctx);
    this.editRules = fullEditRules(this.ctx, this.full); // full mode only: the documented edit rules E-1..E-6
    this.complete = opts.linkComplete ? noteLinkComplete(this.ctx, opts.linkComplete) : null;
    this.view = new EditorView({ parent, state: this.makeState("") });
    const on = <K extends keyof HTMLElementEventMap>(
      target: HTMLElement,
      type: K,
      fn: (e: HTMLElementEventMap[K]) => void,
      capture = false,
    ) => {
      target.addEventListener(type, fn, capture);
      this.cleanup.push(() => target.removeEventListener(type, fn, capture));
    };
    const content = this.view.contentDOM;
    if (opts.onKeyDown) {
      const handler = opts.onKeyDown;
      // Keys typed inside a full-mode table cell belong to the cell, not to the editor's selection.
      on(
        this.view.dom,
        "keydown",
        (e) =>
          !inTableCell(e.target) &&
          !inEmbed(e.target) &&
          !inInnerEditor(e.target, this.view.dom) &&
          handler(e, this),
        true,
      );
    }
    // An address pasted over a selection makes the selection a link (the same edit as Insert link).
    on(this.view.dom, "paste", (e) => this.pasteLink(e), true);
    // A composition inside an inner editor (a note embed edited inline) is that editor's, not this one's.
    on(content, "compositionstart", (e) => {
      if (inInnerEditor(e.target, this.view.dom)) return;
      this.cancelBlurRelease();
      this.compositionReleased = false;
      this.ctx.composing = true;
    });
    // A composition that goes on after focus came back or while the editor is visible needs no fallback. One the
    // fallback already released holds the live session's remote edits again.
    on(content, "compositionupdate", (e) => {
      if (inInnerEditor(e.target, this.view.dom) || !this.view.hasFocus) return;
      this.cancelBlurRelease();
      if (this.compositionReleased) {
        this.compositionReleased = false;
        this.ctx.composing = true;
      }
    });
    on(content, "compositionend", (e) => {
      if (inInnerEditor(e.target, this.view.dom)) return;
      this.cancelBlurRelease();
      this.compositionReleased = false;
      this.ctx.composing = false;
      // Let CodeMirror read the committed text from the DOM first, then rebuild the decorations.
      setTimeout(() => this.refresh(), 0);
      // A live session applies what it held back during the composition. CodeMirror's own compositionend handler
      // ran first (it was registered first) and queued its read of pending DOM changes as a microtask; this one is
      // queued after it, so the committed text is in the state before any remote change (order, not a delay).
      if (this.collabListener) queueMicrotask(() => this.collabListener?.compositionEnd());
    });
    // Leaving a full-mode table cell releases what a live session held back while it was edited.
    on(this.view.dom, "focusout", (e) => {
      if (this.collabListener && inTableCell(e.target))
        queueMicrotask(() => this.collabListener?.compositionEnd());
      // Some IMEs (Android keyboards, iOS, a few Windows IMEs) move focus without ever sending compositionend.
      if (this.collabListener) this.armBlurRelease();
    });
    on(this.view.dom, "focusin", () => this.cancelBlurRelease());
    const onVisibility = (): void => {
      if (document.hidden && this.collabListener) this.armBlurRelease();
    };
    document.addEventListener("visibilitychange", onVisibility);
    this.cleanup.push(() => document.removeEventListener("visibilitychange", onVisibility));
    this.cleanup.push(() => this.cancelBlurRelease());
  }

  private cancelBlurRelease(): void {
    if (this.blurTimer !== null) clearTimeout(this.blurTimer);
    this.blurTimer = null;
  }

  /**
   * Remote edits wait for the end of a composition, and the end is `compositionend`. When the editor loses focus or the
   * page is hidden in the middle of one, the browser normally commits it and sends that event. If it has not arrived
   * COMPOSITION_FALLBACK_MS later (the same 300 ms as commitComposition) and the editor still has no focus, the
   * composition is over for the live session: CodeMirror first reads whatever the DOM holds (the composed text is
   * already in the document, so nothing is dropped), then the held updates are applied once, in order. A late
   * compositionend only drains an empty queue. Focus returning or a new composition cancels the wait.
   */
  private armBlurRelease(): void {
    if (this.blurTimer !== null || this.destroyed) return;
    if (!(this.ctx.composing || this.view.composing || this.view.compositionStarted)) return;
    this.blurTimer = setTimeout(() => {
      this.blurTimer = null;
      if (this.destroyed || this.compositionReleased) return;
      if (this.view.hasFocus && !document.hidden) return; // it came back
      this.releaseStuckComposition();
    }, COMPOSITION_FALLBACK_MS);
  }

  private releaseStuckComposition(): void {
    this.compositionReleased = true;
    this.ctx.composing = false;
    this.view.dispatch({}); // CodeMirror reads input it has not handed over yet
    this.refresh();
    this.collabListener?.compositionEnd();
  }

  private pasteLink(e: ClipboardEvent): void {
    if (this.destroyed || this.isReadOnly() || this.codeMode || this.ctx.composing) return;
    if (this.view.composing || inTableCell(e.target) || inEmbed(e.target)) return;
    if (inInnerEditor(e.target, this.view.dom)) return;
    const sel = this.view.state.selection;
    if (sel.ranges.length !== 1 || sel.main.empty) return;
    const url = (e.clipboardData?.getData("text/plain") ?? "").trim();
    if (!isLinkUrl(url)) return;
    const edit = linkEdit(this.getLineView(), this.getSelection(), url);
    if (!edit) return;
    e.preventDefault();
    e.stopPropagation();
    this.applyEdit(edit);
  }

  private modeExtensions(mode: EditorMode) {
    // Code mode draws no Markdown whatever the mode (code-mode.css reduces the syntax classes to plain text).
    if (this.codeMode) return [EditorView.editorAttributes.of({ class: "cm-code-mode" })];
    const links = this.linkExtensions(mode === "formatted" || mode === "full");
    if (mode === "formatted")
      return [
        fenceTyping,
        this.preview,
        this.chipObjects(),
        this.linkSelection((state) => state.field(this.preview, false)),
        this.resolveButton,
        EditorView.editorAttributes.of({ class: "cm-formatted" }),
        embedExtensions("formatted", this.ctx, appEmbedHost),
        noteEmbedExtensions(this.ctx),
        links,
      ];
    if (mode === "full")
      return [
        fullModeExtensions(this.full),
        this.editRules,
        this.chipObjects(),
        this.linkSelection((state) => state.field(this.full, false)?.deco),
        this.resolveButton,
        embedExtensions("full", this.ctx, appEmbedHost),
        noteEmbedExtensions(this.ctx),
        links,
      ];
    return [fenceTyping, links];
  }

  /**
   * Label and note-link chips as objects: click selects, drag or Alt+Shift+Arrow moves, double click edits a label
   * and opens a note link.
   */
  private chipObjects() {
    return chipObjects({
      composing: () => this.ctx.composing || maybe(this).view?.composing === true,
      blocked: () => this.isLinkListOpen(),
      openLink: this.opts.onOpenLink,
      openLabel: this.opts.openLinkLabel,
    });
  }

  /** A drag or Shift+click across a drawn note-link chip ends on the side of its hidden parts the user sees. */
  private linkSelection(decorations: (state: EditorState) => DecorationSet | undefined) {
    return linkSelectionSnap(
      decorations,
      () => this.ctx.composing || maybe(this).view?.composing === true,
      () => this.ctx.selecting === true,
    );
  }

  /** Ctrl/Cmd+click opens a link and `[[` completes note titles, in every mode (a code note has neither). */
  private linkExtensions(plainClick = false) {
    const { onOpenLink, onOpenLinkInWindow, isMac } = this.opts;
    return [
      onOpenLink
        ? linkClicks(onOpenLink, isMac ?? (() => false), plainClick, onOpenLinkInWindow)
        : [],
      linkChipClipboard(),
      this.complete?.extension ?? [],
    ];
  }

  /** Write back a full-mode table cell being edited (its text reaches the document on blur). */
  private commitCell(): void {
    const el = this.view.dom.ownerDocument.activeElement;
    if (inTableCell(el) && this.view.dom.contains(el)) (el as HTMLElement).blur();
  }

  private makeState(text: string): EditorState {
    const { doc, extension } = documentFor(text);
    return EditorState.create({
      doc,
      extensions: [
        extension, // exact line endings (doc-text.ts)
        baseExtensions(
          this.historyComp.of(history()),
          this.pointerFocus.held,
          this.langComp.of(this.math ? markdownLanguage : markdownLanguageNoMath),
        ),
        this.pointerFocus.extension,
        pointerSelectGate(this.ctx),
        highlightSpecialChars(), // control characters inside a line stay visible as markers
        highlightActiveLine(),
        // Frontmatter protection (lockTo = end of the BOM + frontmatter). Edits at lockTo or later - the body -
        // pass unchanged.
        EditorState.transactionFilter.of((tr) => lockFilter(tr, this.lockTo, this.shownTo > 0)),
        hiddenPrefixField,
        this.sectionComp.of(this.sectionExtensions()),
        nestedNoteEditor.of(this.opts.nested === true),
        codeNoteExtension({ code: this.codeMode, language: this.codeLanguage }),
        codeHighlight(this.ctx, () => this.lockTo),
        labelsExtension(this.labelDefs),
        previewOptionsExtension({ listIndent: this.listIndent !== null, math: this.math }),
        pasteLabelsExtension((state) => labelDefsOf(state).map((d) => d.name)), // with local labels
        dateChipExtension(() => this),
        suggestionExtension(
          this.ctx,
          () => this.suggestionHost,
          (view) => this.isLinkListOpen() || isEditingChip(view),
        ),
        this.labelComp.of(this.labelExtensions()),
        this.readOnlyComp.of(this.readOnlyExtensions(this.isReadOnly())),
        this.modeComp.of(this.modeExtensions(this.mode)),
        EditorView.updateListener.of((u) => {
          // A live session writes the editor's changes to its document first (collab/binding.ts).
          if (this.collabListener && u.transactions.length > 0)
            this.collabListener.transactions(u.transactions);
          if (u.docChanged) {
            const v = docText(u.state);
            this.changeCbs.forEach((cb) => cb(v));
          }
          if (u.docChanged || u.selectionSet) this.selCbs.forEach((cb) => cb());
          if (u.focusChanged) this.focusCbs.forEach((cb) => cb(u.view.hasFocus));
        }),
      ],
    });
  }

  private labelExtensions() {
    return [
      EditorView.contentAttributes.of({ "aria-label": this.opts.label }),
      placeholder(this.opts.placeholder),
    ];
  }

  /** Accessible name and placeholder (UI language change). */
  setLabels(label: string, placeholderText: string): void {
    if (this.destroyed || (label === this.opts.label && placeholderText === this.opts.placeholder))
      return;
    this.opts.label = label;
    this.opts.placeholder = placeholderText;
    this.view.dispatch({ effects: this.labelComp.reconfigure(this.labelExtensions()) });
  }

  private readOnlyExtensions(ro: boolean) {
    return [EditorState.readOnly.of(ro), EditorView.editable.of(!ro)];
  }

  /** The defined labels drawn as chips in Formatted mode. Applied between IME compositions only (see refresh). */
  setLabelDefs(defs: readonly LabelStyle[]): void {
    this.labelDefs = defs;
    if (!this.destroyed) this.view.dispatch({ effects: setLabelsEffect.of(defs) });
  }

  /**
   * Formatted mode: draw each list nesting level `em` wide (null = the whitespace as typed). Display only; applied
   * between IME compositions like every decoration change.
   */
  setListIndent(em: number | null): void {
    if (this.destroyed || em === this.listIndent) return;
    const was = this.listIndent;
    this.listIndent = em;
    // A CSSOM write (allowed under the strict CSP); the per-level classes multiply it.
    if (em === null) this.view.dom.style.removeProperty("--md-list-indent");
    else this.view.dom.style.setProperty("--md-list-indent", `${String(em)}em`);
    if ((was === null) !== (em === null))
      this.view.dispatch({
        effects: setPreviewOptionsEffect.of({ listIndent: em !== null, math: this.math }),
      });
  }

  /** Draw formulas written as `$...$` / `$$...$$` (display only; the text is never changed). */
  setMath(on: boolean): void {
    if (this.destroyed || on === this.math) return;
    this.math = on;
    // The parser follows the setting: with math off, `$a *b* c$` is ordinary Markdown again.
    this.view.dispatch({
      effects: [
        this.langComp.reconfigure(on ? markdownLanguage : markdownLanguageNoMath),
        setPreviewOptionsEffect.of({ listIndent: this.listIndent !== null, math: on }),
      ],
    });
  }

  noteLinkAtPoint(x: number, y: number, target: Element): LinkHit | null {
    return this.destroyed ? null : linkHitAtPoint(this.view, x, y, target);
  }

  isLinkListOpen(): boolean {
    return !this.destroyed && !!this.complete?.isOpen(this.view.state);
  }

  /** Rebuild the decorations (deferred while composing: compositionend triggers it). */
  refresh(): void {
    if (this.destroyed || this.ctx.composing) return;
    this.syncHidden();
    this.view.dispatch({ effects: refreshEffect.of(null) });
  }

  // ---- inline suggestions ----

  setSuggestionHost(host: SuggestionHost | null): void {
    this.suggestionHost = host;
    this.refreshSuggestion();
  }

  refreshSuggestion(): void {
    if (!this.destroyed) this.view.dispatch({ effects: refreshSuggestionEffect.of(null) });
  }

  shownSuggestion(): InlineSuggestion | null {
    return this.destroyed ? null : shownSuggestion(this.view.state);
  }

  applyBodyEdits(bodyStart: number, edits: readonly AiTextEdit[], expected: string): boolean {
    if (this.destroyed || this.isReadOnly()) return false;
    const state = this.view.state;
    const text = docText(state);
    const changes = [];
    for (const e of edits) {
      const from = storedToPos(text, bodyStart + e.from);
      const to = storedToPos(text, bodyStart + e.to);
      if (from === null || to === null || from < this.lockTo) return false;
      changes.push({ from, to, insert: e.insert });
    }
    const spec = suggestionTransaction(state, changes, expected);
    if (!spec) return false;
    this.view.dispatch(spec);
    return true;
  }

  // ---- EditorAdapter ----

  getValue(): string {
    return docText(this.view.state);
  }

  setValue(text: string): void {
    this.collab?.detach(); // another document: a bound live session ends first
    this.lockTo = 0;
    this.shownTo = 0; // the new state starts with nothing hidden
    this.view.setState(this.makeState(text)); // fresh state: own line endings, empty undo history
    // A fresh state starts "unfocused"; CodeMirror reports only focus changes, so a view that keeps its focus
    // across the swap (a note switched from the keyboard) would show every marker hidden and no label button.
    if (this.view.hasFocus) this.view.dispatch({ effects: focusEffect.of(true) });
  }

  getLineView(): string {
    return viewText(this.view.state);
  }

  getSelection(): Selection {
    const r = this.view.state.selection.main;
    return { from: r.from, to: r.to };
  }

  setSelection(from: number, to = from): void {
    const len = this.view.state.doc.length;
    const c = (p: number) => Math.max(0, Math.min(p, len));
    this.view.dispatch({ selection: EditorSelection.single(c(from), c(to)), scrollIntoView: true });
  }

  applyEdit(edit: FormatEdit): void {
    if (this.isReadOnly()) return;
    const state = this.view.state;
    const changes = state.changes(editToChanges(state, edit));
    const len = changes.newLength;
    const c = (p: number) => Math.max(0, Math.min(p, len));
    this.view.dispatch({
      changes,
      selection: EditorSelection.single(c(edit.selFrom), c(edit.selTo)),
      annotations: isolateHistory.of("full"), // one command = one undo step
      userEvent: "input.format",
      scrollIntoView: true,
    });
    this.view.focus();
  }

  indentLines(outdent: boolean): void {
    if (this.isReadOnly()) return;
    (outdent ? indentLess : indentMore)(this.view);
    this.view.focus();
  }

  /** Insert text at the selection as one undo step (new line breaks take the ending of their region). */
  insertText(text: string): void {
    if (this.isReadOnly()) return;
    const state = this.view.state;
    this.view.dispatch(state.replaceSelection(text), {
      annotations: isolateHistory.of("full"),
      userEvent: "input",
      scrollIntoView: true,
    });
  }

  isReadOnly(): boolean {
    return this.readOnly || this.policyReadOnly;
  }

  posAtCoords(x: number, y: number): number | null {
    // The browser knows which line is under the point right now. CodeMirror's own height map can lag a style that
    // changed a line's height (its resize observer reports later, e.g. under load) and then names a neighbouring
    // line, so the layout is asked first and the height map only when the point is not in the text.
    const hit = caretAt(this.view.dom.ownerDocument, x, y);
    if (hit && this.view.contentDOM.contains(hit.node)) {
      try {
        return this.view.posAtDOM(hit.node, hit.offset);
      } catch {
        // not a position of the document: fall through
      }
    }
    return this.view.posAtCoords({ x, y });
  }

  getMode(): EditorMode {
    return this.mode;
  }

  setMode(mode: EditorMode): void {
    if (mode === this.mode || this.destroyed) return;
    this.commitCell(); // the cell's text goes into the document before its widget is removed
    this.mode = mode;
    this.view.dispatch({ effects: this.modeComp.reconfigure(this.modeExtensions(mode)) });
  }

  setCodeMode(on: boolean, language: string | null = null): void {
    const lang = on ? language : null;
    if ((on === this.codeMode && lang === this.codeLanguage) || this.destroyed) return;
    this.commitCell();
    const modeChanged = on !== this.codeMode;
    this.codeMode = on;
    this.codeLanguage = lang;
    this.view.dispatch({
      effects: [
        ...(modeChanged ? [this.modeComp.reconfigure(this.modeExtensions(this.mode))] : []),
        setCodeNoteEffect.of({ code: on, language: lang }),
      ],
    });
    this.codeCbs.forEach((cb) => cb(on));
  }

  getCodeLanguage(): string | null {
    return this.codeLanguage;
  }

  isCodeMode(): boolean {
    return this.codeMode;
  }

  onCodeModeChange(cb: (on: boolean) => void): () => void {
    this.codeCbs.add(cb);
    return () => this.codeCbs.delete(cb);
  }

  private lockTo = 0;
  /**
   * End of the hidden block: the prefix without its last line break (the break stays between block and body);
   * 0 when nothing is hidden (hideEnd).
   */
  private hideTo = 0;
  /** Whether the prefix is to be hidden, and the length actually hidden now (0 = shown). */
  private hidePrefix = false;
  private shownTo = 0;

  setLockedPrefix(prefix: string): void {
    this.setLock(prefix);
    this.syncHidden();
  }

  private setLock(prefix: string): void {
    const view = toLineView(prefix); // positions: a line break counts as one
    this.lockTo = view.length;
    this.hideTo = hideEnd(prefix, view);
    if (!this.isComposing()) this.view.dispatch({ effects: codeHighlightRefresh.of(null) }); // body start moved
  }

  private sectionExtensions() {
    return this.section === null ? [] : sectionExtension(this.ctx, this.section, () => this.lockTo);
  }

  /**
   * Show only the section of `anchor` (a heading title); everything else is hidden and cannot be changed. null shows
   * the whole note again. For an inner editor of an embed `![[ID#Heading]]`.
   */
  setSection(anchor: string | null): void {
    if (anchor === this.section || this.destroyed) return;
    this.section = anchor;
    this.view.dispatch({ effects: this.sectionComp.reconfigure(this.sectionExtensions()) });
  }

  /** False while a section is shown (setSection) whose heading is not in the text. */
  hasSection(): boolean {
    return (
      this.section === null || sectionBounds(this.getLineView(), this.lockTo, this.section) !== null
    );
  }

  setPrefixHidden(hidden: boolean): void {
    if (hidden === this.hidePrefix || this.destroyed) return;
    this.hidePrefix = hidden;
    this.syncHidden(); // deferred to the end of an IME composition (refresh)
  }

  /** Brings the hidden block in line with lockTo / hidePrefix; never while composing. */
  private syncHidden(): void {
    const want = this.hidePrefix ? this.hideTo : 0;
    if (want === this.shownTo || this.destroyed || this.isComposing()) return;
    this.shownTo = want;
    const sel = this.view.state.selection;
    const lock = this.lockTo;
    const moved = want > 0 && sel.ranges.some((r) => r.anchor < lock || r.head < lock);
    this.view.dispatch({
      effects: setHiddenPrefix.of(want),
      ...(moved && {
        selection: EditorSelection.single(
          Math.max(sel.main.anchor, lock),
          Math.max(sel.main.head, lock),
        ),
      }),
      annotations: Transaction.addToHistory.of(false),
    });
  }

  replacePrefix(prefix: string): void {
    if (this.destroyed) return;
    const view = toLineView(prefix);
    const next = view.length;
    const nextHide = hideEnd(prefix, view);
    const hidden = this.hidePrefix && nextHide > 0;
    const exact = replaceExact(0, this.lockTo, prefix); // the new prefix keeps its own line endings
    const sel = this.view.state.selection;
    const mapped = sel.map(this.view.state.changes(exact.changes), 1);
    this.view.dispatch({
      changes: exact.changes,
      effects: [exact.effects, setHiddenPrefix.of(hidden ? nextHide : 0)],
      ...(hidden && {
        selection: EditorSelection.create(
          mapped.ranges.map((r) =>
            EditorSelection.range(Math.max(r.anchor, next), Math.max(r.head, next)),
          ),
          mapped.mainIndex,
        ),
      }),
      annotations: [Transaction.addToHistory.of(false), prefixReplace.of(true)],
    });
    this.setLock(prefix);
    this.shownTo = hidden ? nextHide : 0;
    this.syncHidden();
  }

  setReadOnly(ro: boolean): void {
    if (ro === this.readOnly || this.destroyed) return;
    this.applyReadOnly(() => (this.readOnly = ro));
  }

  /** Changes one read-only source; the editor is read-only while either one is set. */
  private applyReadOnly(change: () => void): void {
    const was = this.isReadOnly();
    if (!was) this.commitCell(); // still editable: the cell's text is the user's edit
    change();
    const now = this.isReadOnly();
    if (now !== was)
      this.view.dispatch({ effects: this.readOnlyComp.reconfigure(this.readOnlyExtensions(now)) });
  }

  // ---- live session (collab/) ----

  attachCollab(binder: CollabBinder): CollabSession {
    if (this.destroyed) throw new Error("editor destroyed");
    this.collab?.detach();
    const host: CollabHost = {
      state: () => this.view.state,
      dispatch: (spec) => this.view.dispatch(spec),
      bodyStart: () => this.lockTo,
      replacePrefix: (prefix) => this.replacePrefix(prefix),
      // compositionStarted also covers the start of a composition before its first change (and EditContext).
      isComposing: () =>
        !this.compositionReleased && (this.isComposing() || this.view.compositionStarted),
      // A full-mode table cell being edited holds remote changes too (they would redraw the table under the
      // caret); leaving the cell releases them (focusout below).
      holdsRemote: () => {
        const active = this.view.dom.ownerDocument.activeElement;
        return (
          (!this.compositionReleased && (this.isComposing() || this.view.compositionStarted)) ||
          (inTableCell(active) && this.view.dom.contains(active))
        );
      },
      connect: (listener) => {
        this.collabListener = listener;
        return () => {
          if (this.collabListener !== listener) return;
          this.collabListener = null;
          this.collab = null;
        };
      },
      later: (fn) => queueMicrotask(fn),
      // An empty transaction makes CodeMirror read input it has not handed over yet (Android delays some), so a
      // remote change never discards it.
      flushInput: () => {
        if (!this.destroyed) this.view.dispatch({});
      },
      setSessionUndo: (handler) => {
        if (this.destroyed) return;
        this.view.dispatch({
          effects: this.historyComp.reconfigure(
            handler ? sessionUndoExtension(handler) : history(),
          ),
        });
      },
      setPolicyReadOnly: (ro) => {
        if (ro === this.policyReadOnly || this.destroyed) return;
        this.applyReadOnly(() => (this.policyReadOnly = ro));
      },
    };
    const session = binder.bind(host);
    this.collab = session;
    return session;
  }

  focus(): void {
    this.view.focus();
  }

  hasFocus(): boolean {
    return this.view.hasFocus;
  }

  isComposing(): boolean {
    return this.ctx.composing || this.view.composing;
  }

  commitComposition(timeoutMs = COMPOSITION_FALLBACK_MS): Promise<void> {
    if (!this.isComposing()) return Promise.resolve();
    return new Promise((resolve) => {
      const content = this.view.contentDOM;
      let done = false;
      const finish = () => {
        if (done) return;
        done = true;
        clearTimeout(timer);
        content.removeEventListener("compositionend", finish);
        // Give CodeMirror a moment to read the committed text before the command reads the document.
        setTimeout(() => {
          this.ctx.composing = false;
          this.refresh();
          this.collabListener?.compositionEnd();
          resolve();
        }, 20);
      };
      content.addEventListener("compositionend", finish);
      // Fallback: some IMEs only commit on focus loss.
      const timer = setTimeout(() => {
        content.blur();
        this.view.focus();
        finish();
      }, timeoutMs);
    });
  }

  hasCollab(): boolean {
    // The listener is connected while the session binds (its first text is shown before attachCollab returns).
    return this.collab !== null || this.collabListener !== null;
  }

  undo(): void {
    this.view.focus();
    undoView(this.view); // the session's undo while one is bound
  }

  redo(): void {
    this.view.focus();
    undoView(this.view, true);
  }

  onChange(cb: (value: string) => void): () => void {
    this.changeCbs.add(cb);
    return () => this.changeCbs.delete(cb);
  }

  onSelectionChange(cb: () => void): () => void {
    this.selCbs.add(cb);
    return () => this.selCbs.delete(cb);
  }

  onFocusChange(cb: (focused: boolean) => void): () => void {
    this.focusCbs.add(cb);
    return () => this.focusCbs.delete(cb);
  }

  destroy(): void {
    if (this.destroyed) return;
    this.collab?.detach();
    this.destroyed = true;
    this.cleanup.forEach((f) => f());
    for (const s of [this.changeCbs, this.selCbs, this.focusCbs, this.codeCbs]) s.clear();
    this.view.destroy();
  }
}
