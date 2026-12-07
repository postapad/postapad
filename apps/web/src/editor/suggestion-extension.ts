// Inline suggestions: not-yet-applied edits drawn over the text as decorations (a struck-through span for what goes,
// a widget for what comes, and a small bar with Accept / Reject). Nothing here changes the document: the only write
// is `applySuggestion`, one normal transaction (one undo step) that the app runs on an explicit accept.
//
// The app gives the editor a `SuggestionHost`; the field asks it what to show for the current stored text whenever a
// suggestion is shown and the text changes, and on `refreshSuggestionEffect` (the app's suggestions changed). The
// host answers from the text alone, so what is shown never depends on the order of events. IME: while a composition
// runs the decorations are only mapped (never rebuilt) and a new answer waits until it ends (compositionend
// dispatches the refresh effect, cm-extensions.ts).
import { isolateHistory } from "@codemirror/commands";
import {
  Facet,
  Prec,
  StateEffect,
  StateField,
  type EditorState,
  type Extension,
  type Range,
  type TransactionSpec,
} from "@codemirror/state";
import { Decoration, EditorView, WidgetType, keymap, type DecorationSet } from "@codemirror/view";
import { refreshEffect, type PreviewCtx } from "./cm-extensions";
import { docText, replaceExact, toLineView } from "./doc-text";
import "./suggestion.css";

/** One change in editor positions; `insert` is in the note's own bytes (line breaks as stored). */
export interface InlineChange {
  from: number;
  to: number;
  insert: string;
}

/** What the editor shows for one suggestion. */
export interface InlineSuggestion {
  id: string;
  /** Sorted, non-overlapping, in editor positions of the current document. */
  changes: readonly InlineChange[];
  /** The note changed since the suggestion was made: shown greyed, Accept is refused. */
  stale: boolean;
}

export interface SuggestionLabels {
  accept: string;
  reject: string;
  stale: string;
}

export interface SuggestionHost {
  /** The suggestion to show for `text` (the stored text of the editor), or null. Must be pure. */
  current(text: string): InlineSuggestion | null;
  accept(id: string): void;
  reject(id: string): void;
  labels(): SuggestionLabels;
}

/** Re-asks the host (the app's suggestions changed). */
export const refreshSuggestionEffect = StateEffect.define();
const clearEffect = StateEffect.define();

interface Shown {
  value: InlineSuggestion | null;
  deco: DecorationSet;
  /** The document changed during a composition: ask the host again once it ends. */
  dirty: boolean;
}

/**
 * Editor position of a stored-text offset (a CRLF pair is one position), or null when it falls between "\r" and
 * "\n" or outside the text.
 */
export function storedToPos(text: string, offset: number): number | null {
  if (!Number.isInteger(offset) || offset < 0 || offset > text.length) return null;
  if (offset > 0 && text[offset - 1] === "\r" && text[offset] === "\n") return null;
  let pairs = 0;
  for (let i = text.indexOf("\r\n"); i >= 0 && i + 1 < offset; i = text.indexOf("\r\n", i + 2))
    pairs++;
  return offset - pairs;
}

class InsertWidget extends WidgetType {
  constructor(readonly text: string) {
    super();
  }
  override eq(o: InsertWidget): boolean {
    return o.text === this.text;
  }
  toDOM(): HTMLElement {
    const s = document.createElement("span");
    s.className = "cm-ai-ins";
    s.textContent = toLineView(this.text);
    return s;
  }
}

class BarWidget extends WidgetType {
  constructor(
    readonly id: string,
    readonly stale: boolean,
    readonly host: SuggestionHost,
  ) {
    super();
  }
  override eq(o: BarWidget): boolean {
    return o.id === this.id && o.stale === this.stale && o.host === this.host;
  }
  toDOM(): HTMLElement {
    const l = this.host.labels();
    const bar = document.createElement("span");
    bar.className = "cm-ai-bar";
    bar.dataset.testid = "ai-inline-bar";
    bar.dataset.stale = this.stale ? "true" : "false";
    bar.contentEditable = "false";
    const button = (cls: string, label: string, testid: string, run: () => void) => {
      const b = document.createElement("button");
      b.type = "button";
      b.className = `cm-ai-btn ${cls}`;
      b.textContent = label;
      b.dataset.testid = testid;
      // mousedown would move the caret into the widget and blur nothing useful: keep the editor as it is.
      b.addEventListener("mousedown", (e) => e.preventDefault());
      b.addEventListener("click", (e) => {
        e.preventDefault();
        run();
      });
      return b;
    };
    if (this.stale) {
      const note = document.createElement("span");
      note.className = "cm-ai-stale";
      note.textContent = l.stale;
      bar.append(note);
    } else
      bar.append(
        button("cm-ai-accept", l.accept, "ai-inline-accept", () => this.host.accept(this.id)),
      );
    bar.append(
      button("cm-ai-reject", l.reject, "ai-inline-reject", () => this.host.reject(this.id)),
    );
    return bar;
  }
  override ignoreEvent(): boolean {
    return true;
  }
}

const delMark = Decoration.mark({ class: "cm-ai-del" });
const staleLine = Decoration.mark({ class: "cm-ai-del cm-ai-del--stale" });

function build(s: InlineSuggestion | null, host: SuggestionHost, len: number): DecorationSet {
  if (!s || s.changes.length === 0) return Decoration.none;
  const out: Range<Decoration>[] = [];
  let end = 0;
  for (const c of s.changes) {
    const from = Math.max(0, Math.min(c.from, len));
    const to = Math.max(from, Math.min(c.to, len));
    if (to > from) out.push((s.stale ? staleLine : delMark).range(from, to));
    if (c.insert !== "" && !s.stale)
      out.push(Decoration.widget({ widget: new InsertWidget(c.insert), side: 1 }).range(to));
    end = Math.max(end, to);
  }
  out.push(Decoration.widget({ widget: new BarWidget(s.id, s.stale, host), side: 2 }).range(end));
  return Decoration.set(out, true);
}

/** Keeps a stale answer on the old (mapped) ranges so the user still sees what the suggestion was about. */
function settle(
  prev: InlineSuggestion | null,
  next: InlineSuggestion | null,
): InlineSuggestion | null {
  if (!next?.stale || next.changes.length > 0) return next;
  return prev?.id === next.id ? { ...prev, stale: true } : null;
}

const mapChanges = (
  s: InlineSuggestion,
  map: (p: number, assoc: number) => number,
): InlineSuggestion => ({
  ...s,
  changes: s.changes.map((c) => {
    const from = map(c.from, 1);
    return { ...c, from, to: Math.max(from, map(c.to, -1)) };
  }),
});

interface Config {
  ctx: PreviewCtx;
  getHost: () => SuggestionHost | null;
}
const configFacet = Facet.define<Config, Config | null>({ combine: (v) => v[0] ?? null });

const ask = (state: EditorState, host: SuggestionHost): InlineSuggestion | null =>
  host.current(docText(state));

const suggestionField = StateField.define<Shown>({
  create(state) {
    const host = state.facet(configFacet)?.getHost() ?? null;
    const value = host ? ask(state, host) : null;
    return {
      value,
      deco: host ? build(value, host, state.doc.length) : Decoration.none,
      dirty: false,
    };
  },
  update(cur, tr) {
    const cfg = tr.state.facet(configFacet);
    const host = cfg?.getHost() ?? null;
    if (!cfg || !host || tr.effects.some((e) => e.is(clearEffect)))
      return cur.value === null && cur.deco === Decoration.none
        ? cur
        : { value: null, deco: Decoration.none, dirty: false };
    const asked = tr.effects.some((e) => e.is(refreshSuggestionEffect) || e.is(refreshEffect));
    if (!tr.docChanged && !asked && !cur.dirty) return cur;
    // Nothing shown and nothing asked for: plain typing costs nothing.
    if (!asked && !cur.dirty && cur.value === null) return cur;
    const mapped =
      tr.docChanged && cur.value
        ? mapChanges(cur.value, (p, a) => tr.changes.mapPos(p, a))
        : cur.value;
    if (cfg.ctx.composing || tr.isUserEvent("input.type.compose")) {
      // IME: never rebuild while composing; positions only follow the typed text.
      return { value: mapped, deco: cur.deco.map(tr.changes), dirty: true };
    }
    const value = settle(mapped, ask(tr.state, host));
    return { value, deco: build(value, host, tr.state.doc.length), dirty: false };
  },
  provide: (f) => EditorView.decorations.from(f, (v) => v.deco),
});

/** The suggestion field and its keys. `getHost` is read on every use (null: nothing is shown). */
export function suggestionExtension(
  ctx: PreviewCtx,
  getHost: () => SuggestionHost | null,
  /** True while another feature owns Esc (the note-link list, chip text editing): the suggestion leaves the key alone. */
  yieldsEsc: (view: EditorView) => boolean = () => false,
): Extension {
  const keys = Prec.highest(
    keymap.of([
      {
        key: "Escape",
        run: (view) => {
          const s = view.state.field(suggestionField, false)?.value;
          if (!s || ctx.composing || view.composing || yieldsEsc(view)) return false;
          getHost()?.reject(s.id);
          return true;
        },
      },
    ]),
  );
  return [configFacet.of({ ctx, getHost }), suggestionField, keys];
}

/** The suggestion shown in `state`, or null. */
export function shownSuggestion(state: EditorState): InlineSuggestion | null {
  return state.field(suggestionField, false)?.value ?? null;
}

/**
 * The transaction that applies `changes` (editor positions, stored bytes) as one undo step and removes the shown
 * suggestion, or null when the result would not be exactly `expected` (the stored text after the edit).
 */
export function suggestionTransaction(
  state: EditorState,
  changes: readonly InlineChange[],
  expected: string,
): TransactionSpec | null {
  const sorted = [...changes].sort((a, b) => a.from - b.from);
  const effects: StateEffect<unknown>[] = [clearEffect.of(null)];
  let delta = 0;
  for (const c of sorted) {
    const post = c.from + delta;
    effects.push(replaceExact(post, post, c.insert).effects);
    delta += toLineView(c.insert).length - (c.to - c.from);
  }
  const spec: TransactionSpec = {
    changes: sorted.map((c) => replaceExact(c.from, c.to, c.insert).changes),
    effects,
    annotations: isolateHistory.of("full"),
    userEvent: "input.ai",
    scrollIntoView: true,
  };
  return docText(state.update(spec).state) === expected ? spec : null;
}
