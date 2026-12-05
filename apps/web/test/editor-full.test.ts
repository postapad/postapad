// Full-WYSIWYG mode ("Full"): the view never changes the stored text (every corpus case, LF and CRLF, through
// every mode switch), rendering does not depend on the selection, hidden markers are atomic, and while an IME
// composition is active the view is only mapped (per editor instance). Also the prototype edit rules and the table
// model. Runs on EditorState (no DOM) with the same document model as the editor (doc-text.ts).
import { describe, expect, it } from "vitest";
import { Compartment, EditorSelection, EditorState, type Extension } from "@codemirror/state";
import { Decoration, type DecorationSet } from "@codemirror/view";
import { WYSIWYG_CORPUS } from "../src/editor/full/corpus";
import {
  META_LINE_CLASS,
  atomicRanges,
  bodyStart,
  computeFullPreview,
} from "../src/editor/full/full-model";
import { fullModeExtensions, fullModeField } from "../src/editor/full/full-extension";
import {
  backspaceBlockPrefix,
  emptyMarkAround,
  insertionPoint,
} from "../src/editor/full/edit-rules";
import { cellChange, parseTable } from "../src/editor/full/table";
import { docText, documentFor } from "../src/editor/doc-text";
import {
  previewField,
  refreshEffect,
  setLabelsEffect,
  labelsExtension,
  type PreviewCtx,
} from "../src/editor/cm-extensions";

const hidden = (text: string, specs: ReturnType<typeof computeFullPreview>) =>
  specs.flatMap((s) => (s.type === "hide" ? [text.slice(s.from, s.to)] : []));
const apply = (text: string, c: { from: number; to: number; insert: string }) =>
  text.slice(0, c.from) + c.insert + text.slice(c.to);

/** An editor-like state: exact line endings + a mode compartment, as CmEditor builds it. */
function editorState(text: string, ctx: PreviewCtx = { composing: false }, extra: Extension = []) {
  const { doc, extension } = documentFor(text);
  const mode = new Compartment();
  const field = fullModeField(ctx);
  const modes = {
    markdown: [] as Extension,
    formatted: previewField(ctx) as Extension,
    full: fullModeExtensions(field),
  };
  const state = EditorState.create({
    doc,
    extensions: [extension, labelsExtension([]), mode.of(modes.full), extra],
  });
  return { state, mode, modes, field };
}

/** The hidden texts of a decoration set (replace decorations without a widget). */
function hiddenIn(state: EditorState, deco: DecorationSet): string[] {
  const out: string[] = [];
  deco.between(0, state.doc.length, (from, to, d) => {
    if (d.spec.widget === undefined && (d.spec as { block?: boolean }).block !== true && to > from)
      if (d.point) out.push(state.doc.sliceString(from, to));
  });
  return out;
}

describe("full mode keeps the stored text byte-exact", () => {
  for (const c of WYSIWYG_CORPUS) {
    it(c.name, () => {
      const { state, mode, modes, field } = editorState(c.text);
      expect(docText(state)).toBe(c.text);
      // Every spec lies inside the document.
      for (const s of computeFullPreview(state.doc.toString())) {
        if (s.type === "line") expect(s.at).toBeLessThanOrEqual(state.doc.length);
        else if (s.type === "table") expect(s.model.to).toBeLessThanOrEqual(state.doc.length);
        else expect(s.to).toBeLessThanOrEqual(state.doc.length);
      }
      // Mode switches (full -> markdown -> formatted -> full) only reconfigure the view.
      let st = state;
      for (const m of ["markdown", "formatted", "full", "markdown", "full"] as const) {
        st = st.update({ effects: mode.reconfigure(modes[m]) }).state;
        expect(docText(st)).toBe(c.text);
        expect(st.field(field, false) !== undefined).toBe(m === "full");
      }
      // A user edit in full mode changes only its own bytes.
      const typed = st.update({ changes: { from: 0, insert: "가" } }).state;
      expect(docText(typed)).toBe("가" + c.text);
    });
  }
});

describe("computeFullPreview", () => {
  it("hides every marker regardless of the caret", () => {
    const text = "## 제목\n**굵게** [docs](https://e.com) \\* <https://x.y>";
    expect(hidden(text, computeFullPreview(text))).toEqual([
      "## ",
      "**",
      "**",
      "[",
      "](https://e.com)",
      "\\",
      "<",
      ">",
    ]);
  });
  it("does not depend on the selection (the state's caret never reveals syntax)", () => {
    const text = "# 제목\n**굵게** ~~취소~~ `코드`\n- [ ] 할 일\n> 인용";
    const { state, field } = editorState(text);
    const before = hiddenIn(state, state.field(field).deco);
    for (const pos of [0, 3, 6, 12, text.length]) {
      const moved = state.update({ selection: EditorSelection.cursor(pos) }).state;
      expect(moved.field(field)).toBe(state.field(field)); // not even rebuilt
    }
    expect(before).toEqual(["# ", "**", "**", "~~", "~~", "`", "`", "> "]);
  });
  it("hides a setext underline and keeps a thematic break as a rule", () => {
    const text = "Title\n---\n\nabove\n\n---\n\nbelow\n";
    const specs = computeFullPreview(text);
    expect(hidden(text, specs)).toEqual(["---", "---"]);
    expect(specs.some((s) => s.type === "line" && s.cls === "cm-md-hr")).toBe(true);
  });
  it("draws a table as one widget and no inline specs inside it", () => {
    const text = "a\n\n| **x** | y |\n| --- | --- |\n| 1 | 2 |\n";
    const specs = computeFullPreview(text);
    expect(specs.filter((s) => s.type === "table")).toHaveLength(1);
    expect(hidden(text, specs)).toEqual([]);
  });
  it("shows the frontmatter as metadata lines, never as Markdown", () => {
    const text = "---\nid: 01J\ntitle: **x**\n---\n# 제목\n본문 **굵게**\n";
    const body = bodyStart(text);
    expect(text.slice(body)).toBe("# 제목\n본문 **굵게**\n");
    const specs = computeFullPreview(text);
    expect(specs.filter((s) => s.type === "line" && s.cls === META_LINE_CLASS)).toHaveLength(4);
    for (const s of specs) {
      if (s.type === "line" && s.cls === META_LINE_CLASS) continue;
      if (s.type === "line") expect(s.at).toBeGreaterThanOrEqual(body);
      else if (s.type !== "table") expect(s.from).toBeGreaterThanOrEqual(body);
    }
    expect(hidden(text, specs)).toEqual(["# ", "**", "**"]);
  });
  it("leaves brackets without a destination as typed (labels, wiki links, literal text)", () => {
    const text = "array[0] and [not a link] [[01J|노트]] [x](https://e.com)";
    expect(hidden(text, computeFullPreview(text))).toEqual(["[", "](https://e.com)"]);
  });
  it("draws defined labels as chips", () => {
    const text = "할 일 [중요] 끝";
    const specs = computeFullPreview(text, undefined, [{ name: "중요", color: "red" }]);
    expect(hidden(text, specs)).toEqual(["[", "]"]);
    expect(specs.some((s) => s.type === "mark" && s.cls.includes("cm-md-label-red"))).toBe(true);
  });
  it("makes hidden markers and widgets atomic, merged", () => {
    const text = "- [ ] **a**";
    const r = atomicRanges(computeFullPreview(text));
    expect(r.map((x) => text.slice(x.from, x.to))).toEqual(["- [ ] **", "**"]);
  });
});

describe("full-mode field", () => {
  it("is only mapped while its own editor composes; each editor has its own flag", () => {
    const ctxA: PreviewCtx = { composing: false };
    const ctxB: PreviewCtx = { composing: false };
    const a = editorState("가 ", ctxA);
    const b = editorState("가 ", ctxB);
    ctxA.composing = true;
    const typedA = a.state.update({ changes: { from: 2, insert: "**나**" } }).state;
    const typedB = b.state.update({ changes: { from: 2, insert: "**나**" } }).state;
    expect(hiddenIn(typedA, typedA.field(a.field).deco)).toEqual([]); // mapped, not rebuilt
    expect(hiddenIn(typedB, typedB.field(b.field).deco)).toEqual(["**", "**"]);
    // A composition-typed transaction is mapped even before the flag is set.
    const composed = b.state.update({
      changes: { from: 2, insert: "**다**" },
      userEvent: "input.type.compose",
    }).state;
    expect(hiddenIn(composed, composed.field(b.field).deco)).toEqual([]);
    // compositionend: the editor clears its flag and dispatches refreshEffect.
    ctxA.composing = false;
    const done = typedA.update({ effects: refreshEffect.of(null) }).state;
    expect(hiddenIn(done, done.field(a.field).deco)).toEqual(["**", "**"]);
    expect(docText(done)).toBe("가 **나**");
  });
  it("rebuilds on a read-only change (widgets not interactive) and on a new label set", () => {
    const ro = new Compartment();
    const { state, field } = editorState(
      "[확인] - [ ] x\n\n- [ ] y",
      undefined,
      ro.of(EditorState.readOnly.of(false)),
    );
    const interactive = (st: EditorState) => {
      const out: boolean[] = [];
      st.field(field).deco.between(0, st.doc.length, (_f, _t, d) => {
        const w = d.spec.widget as { interactive?: boolean } | undefined;
        if (w && "interactive" in w) out.push(w.interactive!);
      });
      return out;
    };
    expect(interactive(state)).toEqual([true]);
    const locked = state.update({ effects: ro.reconfigure(EditorState.readOnly.of(true)) }).state;
    expect(locked.readOnly).toBe(true);
    expect(interactive(locked)).toEqual([false]);
    const labelled = state.update({
      effects: setLabelsEffect.of([{ name: "확인", color: "blue" }]),
    }).state;
    expect(hiddenIn(state, state.field(field).deco)).not.toContain("[");
    expect(hiddenIn(labelled, labelled.field(field).deco)).toContain("[");
  });
  it("provides atomic ranges and the table models", () => {
    const text = "**a** b\n\n| x | y |\n| - | - |\n| 1 | 2 |\n";
    const { state, field } = editorState(text);
    const v = state.field(field);
    expect(v.tables).toHaveLength(1);
    const ranges: string[] = [];
    v.atomic.between(0, state.doc.length, (from, to) => {
      ranges.push(state.doc.sliceString(from, to));
    });
    expect(ranges).toEqual(["**", "**", "| x | y |\n| - | - |\n| 1 | 2 |"]);
    expect(v.deco).not.toBe(Decoration.none);
  });
});

describe("table model", () => {
  it("finds cell ranges with and without outer pipes, unescaping \\|", () => {
    const text = "| expr | note |\n| :-- | --: |\n| `a \\| b` | pipe |\n";
    const t = parseTable(text, 0, text.length - 1);
    expect(t.rows.map((r) => r.map((c) => c.text))).toEqual([
      ["expr", "note"],
      ["`a | b`", "pipe"],
    ]);
    expect(t.align).toEqual(["left", "right"]);
    const bare = "a | b\n--|--\n1 | 2";
    expect(parseTable(bare, 0, bare.length).rows.map((r) => r.map((c) => c.text))).toEqual([
      ["a", "b"],
      ["1", "2"],
    ]);
  });
  it("a cell edit replaces only that cell's source (padding and CRLF kept)", () => {
    const text = "| name  | qty |\r\n|:------|----:|\r\n| apple |   3 |\r\n";
    const t = parseTable(text, 0, text.length - 2);
    const cell = t.rows[1]![1]!;
    expect(apply(text, cellChange(cell, "4|5"))).toBe(
      "| name  | qty |\r\n|:------|----:|\r\n| apple |   4\\|5 |\r\n",
    );
  });
  it("a cell edit in a CRLF note keeps every line ending (editor document model)", () => {
    const text = "앞\r\n\r\n| a | b |\r\n| - | - |\r\n| 1 | 2 |\r\n뒤";
    const { state, field } = editorState(text);
    const cell = state.field(field).tables[0]!.rows[1]![0]!;
    const next = state.update({ changes: cellChange(cell, "한글") }).state;
    expect(docText(next)).toBe("앞\r\n\r\n| a | b |\r\n| - | - |\r\n| 한글 | 2 |\r\n뒤");
  });
});

describe("prototype edit rules (dev page only)", () => {
  it("typing at the end of bold continues the bold; code spans and links do not", () => {
    expect(insertionPoint("**bold** x", 8, false)).toBe(6);
    expect(insertionPoint("**bold** x", 8, true)).toBe(8);
    expect(insertionPoint("~~del~~", 7, false)).toBe(5);
    expect(insertionPoint("`code`", 6, false)).toBe(6);
    expect(insertionPoint("**한글**", 6, false)).toBe(4);
  });
  it("Backspace at the start of a block removes only its hidden prefix", () => {
    // [line, length of its hidden prefix (caret goes right after it), line after Backspace]
    const cases: Array<[string, number, string]> = [
      ["## Title", 3, "Title"],
      ["> quote", 2, "quote"],
      ["> > inner", 4, "> inner"],
      ["  - item", 4, "  item"],
      ["1. step", 3, "step"],
      ["- [ ] todo", 6, "- todo"],
      ["> - [x] done", 8, "> - done"],
    ];
    for (const [line, prefix, want] of cases) {
      const text = `before\n${line}`;
      const change = backspaceBlockPrefix(text, 7 + prefix);
      expect(change, line).not.toBeNull();
      expect(apply(text, change!), line).toBe(`before\n${want}`);
    }
    expect(backspaceBlockPrefix("plain text", 3)).toBeNull();
  });
  it("deleting the last character of a mark removes the empty markers", () => {
    expect(emptyMarkAround("a **** b", 4)).toEqual({ from: 2, to: 6 });
    expect(emptyMarkAround("~~~~", 2)).toEqual({ from: 0, to: 4 });
    expect(emptyMarkAround("*****", 2)).toBeNull();
    expect(emptyMarkAround("**x**", 2)).toBeNull();
  });
});

describe("full-mode view cost", () => {
  it("builds the view of a 3000-line note quickly", () => {
    const block = WYSIWYG_CORPUS.filter((c) => c.area !== "crlf")
      .map((c) => c.text)
      .join("\n");
    let text = "";
    while (text.split("\n").length < 3000) text += block + "\n";
    const t0 = performance.now();
    const specs = computeFullPreview(text);
    const ms = performance.now() - t0;
    expect(specs.length).toBeGreaterThan(1000);
    expect(ms).toBeLessThan(2000); // generous for CI
  });
});
