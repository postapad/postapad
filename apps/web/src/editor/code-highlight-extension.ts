// Syntax highlighting in the editor, as decorations only: the text is never touched. Two places hold code:
//   * fenced code blocks with a language word (```js), in every editor mode and also inside quotes and lists;
//   * a whole code note whose `code` key is a language id (the body after the frontmatter).
// The language parsers load lazily (code-highlight-loaders.ts); until one arrives the code shows plain, then the
// colours appear. IME safety: while a composition is active the marks are only mapped through changes, never
// rebuilt (compositionend asks for a refresh).
import { ensureSyntaxTree, syntaxTree } from "@codemirror/language";
import {
  StateEffect,
  StateField,
  type EditorState,
  type Extension,
  type Range,
} from "@codemirror/state";
import {
  Decoration,
  EditorView,
  ViewPlugin,
  type DecorationSet,
  type ViewUpdate,
} from "@codemirror/view";
import type { PreviewCtx } from "./cm-extensions";
import { refreshEffect } from "./cm-extensions";
import { fenceLanguageWord, findCodeLanguage } from "./code-languages";
import { highlightCode, mapRanges, MAX_HIGHLIGHT_CHARS, type CodeSegment } from "./code-highlight";
import { loadedParser, loadParser } from "./code-highlight-loaders";

/** Code note state of the editor: whether the whole note is code, and its language id (null = no highlighting). */
export interface CodeNoteState {
  code: boolean;
  language: string | null;
}
export const setCodeNoteEffect = StateEffect.define<CodeNoteState>();
/** Rebuild the highlight marks (the locked frontmatter changed, a parser arrived). */
export const codeHighlightRefresh = StateEffect.define<null>();

export const codeNoteField = StateField.define<CodeNoteState>({
  create: () => ({ code: false, language: null }),
  update: (v, tr) => {
    for (const e of tr.effects) if (e.is(setCodeNoteEffect)) v = e.value;
    return v;
  },
});
/** The code note state of `state` with its initial value (a document switch keeps it). */
export const codeNoteExtension = (initial: CodeNoteState): Extension =>
  codeNoteField.init(() => initial);

interface Block {
  lang: string;
  segments: CodeSegment[];
}

const classDecos = new Map<string, Decoration>();
const classDeco = (cls: string) => {
  let d = classDecos.get(cls);
  if (!d) classDecos.set(cls, (d = Decoration.mark({ class: cls })));
  return d;
};

/** Code blocks of the document that have a language we know. `bodyStart` = first position after the frontmatter. */
export function codeBlocks(state: EditorState, bodyStart: number): Block[] {
  const note = state.field(codeNoteField, false);
  const len = state.doc.length;
  if (len > MAX_HIGHLIGHT_CHARS * 4) return [];
  if (note?.code) {
    const lang = findCodeLanguage(note.language);
    return lang && len > bodyStart
      ? [{ lang: lang.id, segments: [{ from: bodyStart, to: len }] }]
      : [];
  }
  const blocks: Block[] = [];
  const tree = ensureSyntaxTree(state, len, 50) ?? syntaxTree(state);
  tree.iterate({
    enter(node) {
      if (node.name !== "FencedCode") return;
      const info = node.node.getChild("CodeInfo");
      const lang = info
        ? findCodeLanguage(fenceLanguageWord(state.sliceDoc(info.from, info.to)))
        : null;
      if (!lang) return false;
      const segments: CodeSegment[] = [];
      for (const t of node.node.getChildren("CodeText")) {
        let to = t.to;
        if (to > t.from && state.sliceDoc(to - 1, to) === "\n") to--; // a line's text ends before its break
        segments.push({ from: t.from, to });
      }
      if (segments.length > 0) blocks.push({ lang: lang.id, segments });
      return false;
    },
  });
  return blocks;
}

/** The highlight marks of the document, and the language ids that still have to be loaded. */
export function buildCodeMarks(
  state: EditorState,
  bodyStart: number,
): { marks: DecorationSet; missing: Set<string> } {
  const missing = new Set<string>();
  const out: Range<Decoration>[] = [];
  for (const b of codeBlocks(state, bodyStart)) {
    const parser = loadedParser(b.lang);
    if (!parser) {
      missing.add(b.lang);
      continue;
    }
    const code = b.segments.map((s) => state.sliceDoc(s.from, s.to)).join("\n");
    for (const r of mapRanges(b.segments, highlightCode(parser, b.lang, code)))
      out.push(classDeco(r.cls).range(r.from, r.to));
  }
  return { marks: Decoration.set(out, true), missing };
}

/**
 * The highlight plugin. `bodyStart` returns the position where the body starts (the end of the locked
 * frontmatter); `ctx.composing` is the editor's IME flag.
 */
export function codeHighlight(ctx: PreviewCtx, bodyStart: () => number): Extension {
  return ViewPlugin.fromClass(
    class {
      marks: DecorationSet = Decoration.none;
      private gone = false;
      private readonly asked = new Set<string>();
      constructor(readonly view: EditorView) {
        this.rebuild(view.state);
      }
      update(u: ViewUpdate): void {
        if (ctx.composing || u.transactions.some((tr) => tr.isUserEvent("input.type.compose"))) {
          this.marks = this.marks.map(u.changes);
          return;
        }
        const force = u.transactions.some((tr) =>
          tr.effects.some(
            (e) => e.is(codeHighlightRefresh) || e.is(refreshEffect) || e.is(setCodeNoteEffect),
          ),
        );
        if (u.docChanged || force) this.rebuild(u.state);
      }
      private rebuild(state: EditorState): void {
        const { marks, missing } = buildCodeMarks(state, bodyStart());
        this.marks = marks;
        for (const id of missing) {
          if (this.asked.has(id)) continue;
          this.asked.add(id);
          void loadParser(id).then((p) => {
            if (p && !this.gone) this.view.dispatch({ effects: codeHighlightRefresh.of(null) });
          });
        }
      }
      destroy(): void {
        this.gone = true;
      }
    },
    { decorations: (p) => p.marks },
  );
}
