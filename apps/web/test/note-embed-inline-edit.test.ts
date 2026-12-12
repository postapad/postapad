import { afterEach, describe, expect, it } from "vitest";
import { EditorSelection, EditorState, Transaction, type Extension } from "@codemirror/state";
import { EditorView } from "@codemirror/view";
import type { PreviewCtx } from "../src/editor/cm-extensions";
import { setNoteEmbedHost, type NoteEmbedHost } from "../src/editor/note-embed/host";
import { setInlineEditFactory, setNoteEmbedEdit } from "../src/editor/note-embed/inline-edit";
import { NoteEmbedEditWidget } from "../src/editor/note-embed/note-embed-edit-widget";
import {
  nestedNoteEditor,
  noteEmbedExtensions,
} from "../src/editor/note-embed/note-embed-extension";
import { NoteEmbedWidget } from "../src/editor/note-embed/note-embed-widget";
import { sectionBounds, sectionExtension } from "../src/editor/note-embed/section-range";

// "Edit inline": which widget draws a block note embed, that the outer editor keeps it through an IME composition,
// and the section lock of an inner editor showing `![[ID#Heading]]`.

const ID = "01J0000000000000000000000A";
const host: NoteEmbedHost = {
  load: () => Promise.reject(new Error("not in this test")),
  changed: () => false,
  subscribe: () => () => undefined,
  rootId: () => "01J0000000000000000000000R",
  open: () => undefined,
  renderOptions: () => ({}),
  toggle: () => Promise.resolve(null),
  onAction: () => undefined,
};

function widgets(state: EditorState): unknown[] {
  const out: unknown[] = [];
  for (const d of state.facet(EditorView.decorations)) {
    if (typeof d === "function") continue;
    d.between(0, state.doc.length, (_f, _t, v) => {
      out.push((v.spec as { widget?: unknown }).widget);
    });
  }
  return out;
}

function outer(ctx: PreviewCtx, extra: Extension = []) {
  return EditorState.create({
    doc: `top\n\n![[${ID}|A]]\n\nend\n`,
    extensions: [noteEmbedExtensions(ctx), extra],
  });
}

afterEach(() => {
  setNoteEmbedHost(undefined);
  setInlineEditFactory(undefined);
  setNoteEmbedEdit(false);
});

describe("note embed widget choice", () => {
  it("draws an editor frame only with Edit inline on, and never inside an inner editor", () => {
    setNoteEmbedHost(host);
    const ctx = { composing: false };
    expect(widgets(outer(ctx))[0]).toBeInstanceOf(NoteEmbedWidget);
    setInlineEditFactory(() => null);
    setNoteEmbedEdit(true);
    expect(widgets(outer(ctx))[0]).toBeInstanceOf(NoteEmbedEditWidget);
    expect(widgets(outer(ctx, nestedNoteEditor.of(true)))[0]).toBeInstanceOf(NoteEmbedWidget);
  });

  it("keeps the same frame while composing and after typing elsewhere (the inner editor survives)", () => {
    setNoteEmbedHost(host);
    setInlineEditFactory(() => null);
    setNoteEmbedEdit(true);
    const ctx = { composing: false };
    let state = outer(ctx);
    const first = widgets(state)[0] as NoteEmbedEditWidget;
    ctx.composing = true;
    state = state.update({
      changes: { from: 0, insert: "가" },
      userEvent: "input.type.compose",
    }).state;
    expect(widgets(state)[0]).toBe(first); // mapped, not rebuilt
    ctx.composing = false;
    state = state.update({ changes: { from: 0, insert: "x" }, userEvent: "input.type" }).state;
    const again = widgets(state)[0] as NoteEmbedEditWidget;
    expect(again.eq(first)).toBe(true); // a rebuild makes an equal widget: CodeMirror keeps its DOM
  });
});

describe("section lock of an inner editor", () => {
  const PREFIX = "---\nid: X\n---\n";
  const TEXT = `${PREFIX}intro\n\n## One\nfirst\n\n## Two\nsecond\n`;
  const start = PREFIX.length;

  it("finds the section's editable range without the line break before the next heading", () => {
    const b = sectionBounds(TEXT, start, "One")!;
    expect(TEXT.slice(b.from, b.to)).toBe("## One\nfirst\n");
    const last = sectionBounds(TEXT, start, "Two")!;
    expect(last.to).toBe(TEXT.length);
    expect(sectionBounds(TEXT, start, "Three")).toBeNull();
  });

  const make = (ctx: PreviewCtx = { composing: false }) =>
    EditorState.create({ doc: TEXT, extensions: sectionExtension(ctx, "One", () => start) });
  const at = (s: string) => TEXT.indexOf(s);

  it("accepts typing inside the section and at its end", () => {
    let st = make();
    st = st.update({ changes: { from: at("first"), insert: "1 " }, userEvent: "input.type" }).state;
    const end = sectionBounds(st.doc.toString(), start, "One")!.to;
    st = st.update({ changes: { from: end, insert: "!" }, userEvent: "input.type" }).state;
    expect(st.doc.toString()).toBe(`${PREFIX}intro\n\n## One\n1 first\n!\n## Two\nsecond\n`);
  });

  it("drops user edits outside the section, IME composition included", () => {
    const st = make();
    for (const ev of ["input.type", "input.type.compose", "delete", "input.paste"]) {
      const out = st.update({ changes: { from: at("intro"), insert: "x" }, userEvent: ev }).state;
      expect(out.doc.toString()).toBe(TEXT);
      const after = st.update({
        changes: { from: at("second"), insert: "y" },
        userEvent: ev,
      }).state;
      expect(after.doc.toString()).toBe(TEXT);
    }
  });

  it("clamps select-all to the section, so deleting it keeps the rest", () => {
    let st = make();
    st = st.update({
      selection: EditorSelection.single(0, TEXT.length),
      userEvent: "select",
    }).state;
    const b = sectionBounds(TEXT, start, "One")!;
    expect([st.selection.main.from, st.selection.main.to]).toEqual([b.from, b.to]);
    // Deleting the whole section would remove its heading: dropped.
    const del = st.update({
      changes: { from: b.from, to: b.to },
      userEvent: "delete.selection",
    }).state;
    expect(del.doc.toString()).toBe(TEXT);
    // Deleting the text under the heading is fine.
    const body = st.update({
      changes: { from: at("first"), to: at("first") + 5 },
      userEvent: "delete.selection",
    }).state;
    expect(body.doc.toString()).toBe(`${PREFIX}intro\n\n## One\n\n\n## Two\nsecond\n`);
  });

  it("lets the note's own loads and stored updates through (no user event)", () => {
    const st = make();
    const out = st.update({
      changes: { from: at("second"), insert: "stored " },
      annotations: Transaction.addToHistory.of(false),
    }).state;
    expect(out.doc.toString()).toContain("stored second");
  });

  it("hides everything outside the section, and only maps the hidden blocks while composing", () => {
    const ctx = { composing: false };
    let st = make(ctx);
    const ranges = (s: EditorState) => {
      const out: [number, number][] = [];
      for (const d of s.facet(EditorView.decorations)) {
        if (typeof d === "function") continue;
        d.between(0, s.doc.length, (f, t) => {
          out.push([f, t]);
        });
      }
      return out;
    };
    expect(ranges(st)).toEqual([
      [0, at("## One") - 1],
      [at("## Two"), TEXT.length],
    ]);
    ctx.composing = true;
    st = st.update({
      changes: { from: at("first"), insert: "## X\n" }, // would end the section here once rebuilt
      userEvent: "input.type.compose",
    }).state;
    expect(ranges(st)[1]![0]).toBe(at("## Two") + 5); // mapped only
  });
});
