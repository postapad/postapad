// The ONE module for CodeMirror setup shared by every editor instance: Markdown language and syntax classes,
// the live-preview decoration field (IME-safe), keymaps, and the base extensions. Keep it single: a second
// copy of decoration mapping or keymaps in another file is how editors drift apart.
import {
  EditorSelection,
  EditorState,
  Prec,
  StateEffect,
  StateField,
  type Extension,
  type Range,
  type Transaction,
} from "@codemirror/state";
import {
  Decoration,
  EditorView,
  ViewPlugin,
  WidgetType,
  keymap,
  type DecorationSet,
} from "@codemirror/view";
import { defaultKeymap, history, historyKeymap, insertNewline, redo } from "@codemirror/commands";
import {
  Language,
  defineLanguageFacet,
  ensureSyntaxTree,
  languageDataProp,
  syntaxHighlighting,
} from "@codemirror/language";
import { tagHighlighter, tags } from "@lezer/highlight";
import {
  computeLivePreview,
  type LabelStyle,
  type PreviewOptions,
  type SelRange,
} from "./live-preview";
import { localLabelsOfText, sameNames } from "../labels/local";
import { markdownParser, markdownParserNoMath } from "./markdown";
import { mathDeco } from "./math-widget";
import { viewText } from "./doc-text";
import { fenceFreeze } from "./fence-typing";
import { TaskWidget } from "./task-widget";
import { getLinkResolver } from "./links/link-resolver";
import { LinkTitleWidget } from "./links/link-widget";
import { searchExtension } from "./search-extension";

// ---- language ------------------------------------------------------------------------------------------------

const markdownData = defineLanguageFacet({
  commentTokens: { block: { open: "<!--", close: "-->" } },
});
export const markdownLanguage = new Language(
  markdownData,
  markdownParser.configure({ props: [languageDataProp.add({ Document: markdownData })] }),
  [],
  "markdown",
);
/** The editor language with math parsing off (the mathRendering setting). */
export const markdownLanguageNoMath = new Language(
  markdownData,
  markdownParserNoMath.configure({ props: [languageDataProp.add({ Document: markdownData })] }),
  [],
  "markdown",
);

/** Syntax classes only (no injected theme CSS): editor.css styles them in both modes. */
const markdownHighlighter = tagHighlighter([
  { tag: tags.heading, class: "tok-heading" },
  { tag: tags.emphasis, class: "tok-emphasis" },
  { tag: tags.strong, class: "tok-strong" },
  { tag: tags.strikethrough, class: "tok-strike" },
  { tag: tags.link, class: "tok-link" },
  { tag: tags.url, class: "tok-url" },
  { tag: tags.monospace, class: "tok-code" },
  { tag: tags.processingInstruction, class: "tok-mark" },
  { tag: tags.quote, class: "tok-quote" },
  { tag: tags.comment, class: "tok-comment" },
  { tag: tags.labelName, class: "tok-label" },
  { tag: tags.contentSeparator, class: "tok-hr" },
]);

// ---- keymap ---------------------------------------------------------------------------------------------------

/**
 * CodeMirror default bindings removed in this app (reversible defaults: delete a key here to restore it).
 *   Mod-/      toggleComment: Ctrl/Cmd+/ opens the app's keyboard-shortcut help instead.
 *   Alt-A      toggleBlockComment (Ctrl-A on Mac): comments are not a note feature; Ctrl+A must select all on Mac.
 *   Mod-Enter  insertBlankLine: Ctrl/Cmd+Enter toggles a checklist box.
 *   Mod-i      selectParentSyntax: Ctrl/Cmd+I is italic.
 *   Mod-Alt-\  indentSelection: language re-indentation would rewrite leading whitespace of whole lines.
 */
export const REMOVED_CM_KEYS: readonly string[] = [
  "Mod-/",
  "Alt-A",
  "Mod-Enter",
  "Mod-i",
  "Mod-Alt-\\",
];

const editorKeymap = defaultKeymap.filter((b) => !b.key || !REMOVED_CM_KEYS.includes(b.key));

/**
 * Redo on Mod+Shift+Z everywhere (the Edit menu shows that chord). CodeMirror binds it only on macOS and Linux;
 * Windows keeps Ctrl+Y as well.
 */
const redoKeymap = [{ key: "Mod-Shift-z", run: redo, preventDefault: true }];

// ---- live preview ---------------------------------------------------------------------------------------------

/** Never innerHTML: widgets are built with createElement/textContent. */
class BulletWidget extends WidgetType {
  override eq(): boolean {
    return true;
  }
  toDOM(): HTMLElement {
    const s = document.createElement("span");
    s.className = "cm-md-bullet";
    s.textContent = "•";
    return s;
  }
}
const bulletDeco = Decoration.replace({ widget: new BulletWidget() });
const hideDeco = Decoration.replace({});
const taskDecos = new Map<string, Decoration>();
const taskDeco = (checked: boolean, interactive: boolean) => {
  const k = `${checked}|${interactive}`;
  let d = taskDecos.get(k);
  if (!d)
    taskDecos.set(k, (d = Decoration.replace({ widget: new TaskWidget(checked, interactive) })));
  return d;
};
const markDecos = new Map<string, Decoration>();
const markDeco = (cls: string) => {
  let d = markDecos.get(cls);
  if (!d) markDecos.set(cls, (d = Decoration.mark({ class: cls })));
  return d;
};
const lineDecos = new Map<string, Decoration>();
const lineDeco = (cls: string) => {
  let d = lineDecos.get(cls);
  if (!d) lineDecos.set(cls, (d = Decoration.line({ class: cls })));
  return d;
};

/** Live-preview decorations for `state` (selections empty = render everything). */
export function buildDecorations(state: EditorState, sels: readonly SelRange[]): DecorationSet {
  const tree = ensureSyntaxTree(state, state.doc.length, 200) ?? undefined;
  const specs = computeLivePreview(
    viewText(state),
    sels,
    tree,
    labelDefsOf(state),
    getLinkResolver(),
    state.field(previewOptionsState, false),
  );
  const interactive = !state.readOnly;
  const out: Range<Decoration>[] = [];
  for (const s of specs) {
    if (s.type === "line") out.push(lineDeco(s.cls).range(s.at));
    else if (s.to <= s.from) continue;
    else if (s.type === "hide") out.push(hideDeco.range(s.from, s.to));
    else if (s.type === "bullet") out.push(bulletDeco.range(s.from, s.to));
    else if (s.type === "task") out.push(taskDeco(s.checked, interactive).range(s.from, s.to));
    else if (s.type === "math")
      out.push(
        mathDeco(s.tex, state.sliceDoc(s.from, s.to), s.display, s.block).range(s.from, s.to),
      );
    else if (s.type === "chiptext")
      out.push(
        Decoration.replace({ widget: new LinkTitleWidget(s.text, s.cls, s.title) }).range(
          s.from,
          s.to,
        ),
      );
    else out.push(markDeco(s.cls).range(s.from, s.to));
  }
  return Decoration.set(out, true);
}

/** Replace the defined label set used for chips (the stored text is never touched). */
export const setLabelsEffect = StateEffect.define<readonly LabelStyle[]>();
const labelsState = StateField.define<readonly LabelStyle[]>({
  create: () => [],
  update: (v, tr) => {
    for (const e of tr.effects) if (e.is(setLabelsEffect)) v = e.value;
    return v;
  },
});
/** The note's own local labels (FORMAT.md 6.2, `labels` key), read again when the text changes. */
const localLabelsState = StateField.define<readonly string[]>({
  create: (state) => localLabelsOfText(viewText(state)),
  update: (v, tr) => {
    if (!tr.docChanged) return v;
    const next = localLabelsOfText(viewText(tr.state));
    return sameNames(v, next) ? v : next;
  },
});
/** The vault's label styles plus the note's local labels (gray, marked `local`), cached per change of either. */
const noteLabelsState = StateField.define<readonly LabelStyle[]>({
  create: (state) =>
    withLocal(state.field(labelsState, false) ?? [], state.field(localLabelsState, false) ?? []),
  update: (v, tr) => {
    const global = tr.state.field(labelsState, false) ?? [];
    const local = tr.state.field(localLabelsState, false) ?? [];
    if (
      global === tr.startState.field(labelsState, false) &&
      local === tr.startState.field(localLabelsState, false)
    )
      return v;
    return withLocal(global, local);
  },
});
function withLocal(global: readonly LabelStyle[], local: readonly string[]): readonly LabelStyle[] {
  if (local.length === 0) return global;
  const known = new Set(global.map((l) => l.name.normalize("NFC")));
  const extra = local
    .filter((n) => !known.has(n))
    .map((name) => ({ name, color: "gray", local: true }));
  return extra.length === 0 ? global : [...global, ...extra];
}
/** The label set of the note in `state`: the vault's defined labels plus the note's local ones (empty when none). */
export const labelDefsOf = (state: EditorState): readonly LabelStyle[] =>
  state.field(noteLabelsState, false) ?? state.field(labelsState, false) ?? [];
/** The label set as editor state, with its initial value (a document switch keeps the set). */
export const labelsExtension = (initial: readonly LabelStyle[]): Extension => [
  labelsState.init(() => initial),
  localLabelsState,
  noteLabelsState,
];

/** Replace the live preview's display options (list indent); the text is never touched. */
export const setPreviewOptionsEffect = StateEffect.define<PreviewOptions>();
const previewOptionsState = StateField.define<PreviewOptions>({
  create: () => ({}),
  update: (v, tr) => {
    for (const e of tr.effects) if (e.is(setPreviewOptionsEffect)) v = e.value;
    return v;
  },
});
/** The live preview's display options in `state` (empty before the field exists). */
export const previewOptionsOf = (state: EditorState): PreviewOptions =>
  state.field(previewOptionsState, false) ?? {};
/** The display options as editor state, with their initial value (a document switch keeps them). */
export const previewOptionsExtension = (initial: PreviewOptions): Extension =>
  previewOptionsState.init(() => initial);

/** Force a decoration rebuild (composition ended, mode or read-only changed). */
export const refreshEffect = StateEffect.define();
/** Sets focusField (CodeMirror sends it on focus changes; a fresh state set on a focused view needs it too). */
export const focusEffect = StateEffect.define<boolean>();

/** Whether the view has focus, as editor state (so the preview field can depend on it). */
export const focusField = StateField.define<boolean>({
  create: () => false,
  update: (v, tr) => {
    for (const e of tr.effects) if (e.is(focusEffect)) v = e.value;
    return v;
  },
});

/** DOM-side state the editor state cannot see. One object per editor instance. */
export interface PreviewCtx {
  composing: boolean;
  /** A mouse selection is in progress (the button is down, see pointerSelectGate). */
  selecting?: boolean;
}

/**
 * Whether `tr` only moves the selection while the mouse button is down (the pointer's selection; the browser's own
 * selection change, read back later, may come without the pointer's user event). Revealing markers then would
 * move the text under the pointer: the next mouse move maps into the new layout and the selection jumps (a link chip
 * showing its `[[...]]` source pushes the rest of its line along, and can wrap it). The decorations stay as they
 * were drawn when the button went down; the release rebuilds them (pointerSelectGate).
 */
export const frozenBySelecting = (ctx: PreviewCtx, tr: Transaction): boolean =>
  ctx.selecting === true && !tr.docChanged && !tr.reconfigured && tr.effects.length === 0;

/**
 * The live-preview field. A StateField (not a ViewPlugin) so it may later carry block widgets.
 * IME rule: while a composition is active the decorations are only mapped through changes, never rebuilt
 * (rebuilding around the composition drops or duplicates characters); compositionend dispatches refreshEffect.
 */
export function previewField(ctx: PreviewCtx): StateField<DecorationSet> {
  const sels = (state: EditorState): SelRange[] =>
    state.field(focusField, false)
      ? state.selection.ranges.map((r) => ({ from: r.from, to: r.to }))
      : []; // unfocused: render everything (a stored caret would otherwise keep one block raw)
  return StateField.define<DecorationSet>({
    create: (state) => buildDecorations(state, sels(state)),
    update(deco, tr) {
      if (ctx.composing || tr.isUserEvent("input.type.compose")) return deco.map(tr.changes);
      if (frozenBySelecting(ctx, tr)) return deco;
      // An opening code fence being typed: map only, so the rest of the note does not flash as code.
      const fence = fenceFreeze(tr);
      if (fence.map) return deco.map(tr.changes);
      const force =
        fence.rebuild ||
        tr.effects.some(
          (e) =>
            e.is(refreshEffect) ||
            e.is(focusEffect) ||
            e.is(setLabelsEffect) ||
            e.is(setPreviewOptionsEffect),
        );
      if (!force && !tr.docChanged && !tr.selection && tr.startState.readOnly === tr.state.readOnly)
        return deco;
      return buildDecorations(tr.state, sels(tr.state));
    },
    provide: (f) => EditorView.decorations.from(f),
  });
}

// ---- fonts ----------------------------------------------------------------------------------------------------

/**
 * The bundled UI font loads per unicode-range chunk, so glyphs can swap in after the first layout and change line
 * heights. CodeMirror caches measured heights; re-measure them whenever a font finishes loading so clicks, drops
 * and the cursor map to the right line.
 */
const remeasureOnFontLoad = ViewPlugin.fromClass(
  class {
    private readonly onDone: () => void;
    constructor(private readonly view: EditorView) {
      this.onDone = () => {
        // requestMeasure() alone keeps cached line heights while the content height looks unchanged; CodeMirror
        // itself sets this flag after the first fonts.ready, so a later font load needs the same refresh.
        (
          this.view as unknown as { viewState: { mustMeasureContent: unknown } }
        ).viewState.mustMeasureContent = "refresh";
        this.view.requestMeasure();
      };
      document.fonts.addEventListener("loadingdone", this.onDone);
    }
    destroy(): void {
      document.fonts.removeEventListener("loadingdone", this.onDone);
    }
  },
);

// ---- typing over lines ----------------------------------------------------------------------------------------

/**
 * A character typed over a selection that spans lines (select all, then type). Chromium's own edit of such a
 * selection can leave an empty line behind (after the hidden frontmatter block, for one), which CodeMirror then
 * reads back as "x" plus a line break. The replacement is made here instead, through the same input handlers as
 * typed text, so the text is exactly the typed characters. A composition is never touched: its input is not
 * cancelable.
 */
const typeOverLines = EditorView.domEventHandlers({
  beforeinput(e, view) {
    const text = e.data;
    if (e.inputType !== "insertText" || !text || !e.cancelable || /[\r\n]/.test(text)) return false;
    if (view.composing || view.state.readOnly) return false;
    const sel = view.state.selection;
    if (sel.ranges.length !== 1) return false;
    const { from, to } = sel.main;
    const doc = view.state.doc;
    if (from === to || doc.lineAt(from).number === doc.lineAt(to).number) return false;
    e.preventDefault();
    const insert = () =>
      view.state.update({
        changes: { from, to, insert: text },
        selection: EditorSelection.cursor(from + text.length),
        userEvent: "input.type",
        scrollIntoView: true,
      });
    if (!view.state.facet(EditorView.inputHandler).some((h) => h(view, from, to, text, insert)))
      view.dispatch(insert());
    return true;
  },
});

// ---- pointer focus --------------------------------------------------------------------------------------------

/**
 * A click into an unfocused editor. The focus change rebuilds the live preview (the clicked line shows its
 * markers), and when that happens while the button is still down, the pointer maps into a different layout than
 * the one it was pressed on: the slightest move selects text, or lands far away when a block changes height. So
 * the focus reaches the decorations once the button is released (after CodeMirror's own mouseup handler).
 */
export function pointerFocusGate(): { held: () => boolean; extension: Extension } {
  let held = false;
  const extension = EditorView.domEventHandlers({
    mousedown(e, view) {
      if (held || e.button !== 0 || view.hasFocus) return false;
      held = true;
      const win = view.dom.ownerDocument.defaultView ?? window;
      const release = () => {
        win.removeEventListener("mouseup", release);
        win.removeEventListener("dragend", release, true);
        win.removeEventListener("blur", release);
        held = false;
        if (view.hasFocus && !view.state.field(focusField, false))
          view.dispatch({ effects: focusEffect.of(true) });
      };
      win.addEventListener("mouseup", release); // bubble phase on window: after CodeMirror's document listener
      win.addEventListener("dragend", release, true); // a drag ends without a mouseup
      win.addEventListener("blur", release);
      return false;
    },
  });
  return { held: () => held, extension };
}

/**
 * A mouse selection in a focused editor (a drag, a Shift+click). While the button is down the decorations keep the
 * layout the press was made on (frozenBySelecting); the release, after CodeMirror's own mouseup handler, draws the
 * final selection. Keyboard selection and caret moves reveal as before.
 */
export function pointerSelectGate(ctx: PreviewCtx): Extension {
  return EditorView.domEventHandlers({ mousedown: pointerSelectMouseDown(ctx) });
}

/** The mousedown handler of pointerSelectGate (exported for tests). */
export function pointerSelectMouseDown(
  ctx: PreviewCtx,
): (e: MouseEvent, view: EditorView) => boolean {
  let disarm: (() => void) | null = null;
  return (e, view) => {
    if (e.button !== 0) return false;
    // A press while still "selecting" means the earlier release was missed: finish it, then arm afresh.
    disarm?.();
    ctx.selecting = true;
    const start = view.state;
    const win = view.dom.ownerDocument.defaultView ?? window;
    const release = () => {
      win.removeEventListener("mouseup", release);
      win.removeEventListener("pointerup", release);
      win.removeEventListener("pointercancel", release);
      win.removeEventListener("dragend", release, true);
      win.removeEventListener("blur", release);
      if (disarm === release) disarm = null;
      ctx.selecting = false;
      // Nothing was held back when the selection is still the one the decorations were drawn for. A composition
      // started meanwhile rebuilds on its own end.
      const same = view.state.doc === start.doc && view.state.selection.eq(start.selection);
      if (!same && !ctx.composing && !view.composing && view.dom.isConnected)
        view.dispatch({ effects: refreshEffect.of(null) });
    };
    disarm = release;
    win.addEventListener("mouseup", release); // bubble phase on window: after CodeMirror's document listener
    win.addEventListener("pointerup", release);
    win.addEventListener("pointercancel", release);
    win.addEventListener("dragend", release, true); // a drag ends without a mouseup
    win.addEventListener("blur", release);
    return false;
  };
}

// ---- base -----------------------------------------------------------------------------------------------------

/**
 * Extensions every editable instance shares (history, keymaps, language, input filters, focus tracking).
 * `undoHistory` replaces the editor history (the editor puts it in a compartment: a live session swaps it for the
 * session's undo, collab/undo.ts).
 * `focusHeld`: while true a gained focus is not reported to the decorations yet (see pointerFocusGate).
 */
export function baseExtensions(
  undoHistory: Extension = history(),
  focusHeld: () => boolean = () => false,
  language: Extension = markdownLanguage,
): Extension[] {
  return [
    // Enter = bare newline (no auto-indent). List continuation is done by the typing-key handler, before CM.
    Prec.high(keymap.of([{ key: "Enter", run: insertNewline, shift: insertNewline }])),
    undoHistory,
    searchExtension(),
    keymap.of([...editorKeymap, ...historyKeymap, ...redoKeymap]),
    language,
    syntaxHighlighting(markdownHighlighter),
    focusField,
    EditorView.focusChangeEffect.of((_s, focusing) =>
      focusing && focusHeld() ? null : focusEffect.of(focusing),
    ),
    typeOverLines,
    EditorView.lineWrapping,
    remeasureOnFontLoad,
    EditorView.contentAttributes.of({
      "aria-multiline": "true",
      spellcheck: "false",
      autocorrect: "off",
      autocapitalize: "off",
    }),
  ];
}
