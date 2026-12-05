import { describe, expect, it } from "vitest";
import { EditorSelection, EditorState, Transaction } from "@codemirror/state";
import { lockFilter, prefixReplace } from "../src/editor/prefix-lock";

const PREFIX = "---\nid: X\n---\n";

function make(text: string, sep = "\n") {
  const lock = EditorState.create({ doc: PREFIX, extensions: EditorState.lineSeparator.of(sep) })
    .doc.length;
  return {
    lock,
    state: EditorState.create({
      doc: text,
      extensions: [
        EditorState.lineSeparator.of(sep),
        EditorState.transactionFilter.of((tr) => lockFilter(tr, lock)),
      ],
    }),
  };
}

describe("lockFilter", () => {
  it("lets body edits through and drops edits inside the prefix", () => {
    const { state, lock } = make(PREFIX + "body");
    const body = state.update({ changes: { from: lock, insert: "x" }, userEvent: "input.type" });
    expect(body.state.sliceDoc()).toBe(PREFIX + "xbody");
    const inside = state.update({ changes: { from: 2, insert: "z" }, userEvent: "input.type" });
    expect(inside.state.sliceDoc()).toBe(PREFIX + "body");
    const backspace = state.update({
      changes: { from: lock - 1, to: lock },
      userEvent: "delete.backward",
    });
    expect(backspace.state.sliceDoc()).toBe(PREFIX + "body");
  });

  it("clamps select-all replace, select-all delete and a paste over the boundary to the body", () => {
    const { state, lock } = make(PREFIX + "body");
    const len = state.doc.length;
    const typed = state.update({
      changes: { from: 0, to: len, insert: "new" },
      selection: EditorSelection.cursor(3),
      userEvent: "input.type",
    });
    expect(typed.state.sliceDoc()).toBe(PREFIX + "new");
    expect(typed.state.selection.main.head).toBe(lock + 3);
    const deleted = state.update({ changes: { from: 0, to: len }, userEvent: "delete.selection" });
    expect(deleted.state.sliceDoc()).toBe(PREFIX);
    const pasted = state.update({
      changes: { from: lock - 4, to: lock + 2, insert: "P\nQ" },
      userEvent: "input.paste",
    });
    expect(pasted.state.sliceDoc()).toBe(PREFIX + "P\nQdy");
  });

  it("clamps a selection that reaches from the prefix into the body; keeps one inside the prefix", () => {
    const { state, lock } = make(PREFIX + "body");
    const all = state.update({ selection: EditorSelection.range(0, state.doc.length) });
    expect(all.state.selection.main.from).toBe(lock);
    expect(all.state.selection.main.to).toBe(state.doc.length);
    const back = state.update({ selection: EditorSelection.range(state.doc.length, 1) });
    expect(back.state.selection.main.anchor).toBe(state.doc.length);
    expect(back.state.selection.main.head).toBe(lock);
    const inside = state.update({ selection: EditorSelection.range(0, 3) });
    expect(inside.state.selection.main.to).toBe(3);
    const empty = make(PREFIX);
    const none = empty.state.update({ selection: EditorSelection.range(0, PREFIX.length) });
    expect(none.state.selection.main.empty).toBe(true);
    expect(none.state.selection.main.head).toBe(empty.lock);
  });

  it("with a hidden prefix no selection can start or end inside it", () => {
    const lock = PREFIX.length;
    const state = EditorState.create({
      doc: PREFIX + "body",
      extensions: [EditorState.transactionFilter.of((tr) => lockFilter(tr, lock, true))],
    });
    const inside = state.update({ selection: EditorSelection.range(0, 3) });
    expect(inside.state.selection.main.from).toBe(lock);
    expect(inside.state.selection.main.empty).toBe(true);
    const home = state.update({ selection: EditorSelection.cursor(0) });
    expect(home.state.selection.main.head).toBe(lock);
    const typed = state.update({
      changes: { from: lock, insert: "x" },
      selection: EditorSelection.cursor(2),
      userEvent: "input.type",
    });
    expect(typed.state.sliceDoc()).toBe(PREFIX + "xbody");
    expect(typed.state.selection.main.head).toBe(lock);
    const ok = state.update({ selection: EditorSelection.range(lock + 1, lock + 3) });
    expect(ok.state.selection.main.from).toBe(lock + 1);
  });

  it("moves text dropped onto the prefix to the body start (a moved text is never lost)", () => {
    for (const hidden of [false, true]) {
      const lock = PREFIX.length;
      const state = EditorState.create({
        doc: PREFIX + "one\ntwo",
        extensions: [EditorState.transactionFilter.of((tr) => lockFilter(tr, lock, hidden))],
      });
      const from = lock + 4;
      const moved = state.update({
        changes: [
          { from: 0, insert: "two" },
          { from, to: from + 3 },
        ],
        userEvent: "move.drop",
      });
      expect(moved.state.sliceDoc()).toBe(PREFIX + "twoone\n");
      expect(moved.state.selection.main.from).toBe(lock);
      expect(moved.state.selection.main.to).toBe(lock + 3);
      const copied = state.update({ changes: { from: 2, insert: "x" }, userEvent: "input.drop" });
      expect(copied.state.sliceDoc()).toBe(PREFIX + "xone\ntwo");
      // Typing or pasting inside the prefix is still dropped.
      const typed = state.update({ changes: { from: 2, insert: "x" }, userEvent: "input.paste" });
      expect(typed.state.sliceDoc()).toBe(PREFIX + "one\ntwo");
    }
  });

  it("keeps a multi-cursor edit's body parts", () => {
    const { state, lock } = make(PREFIX + "body");
    const tr = state.update({
      changes: [
        { from: 1, insert: "a" },
        { from: lock + 4, insert: "b" },
      ],
      userEvent: "input.type",
    });
    expect(tr.state.sliceDoc()).toBe(PREFIX + "bodyb");
  });

  it("cancels compositions and undo steps that touch the prefix; allows replacePrefix", () => {
    const { state } = make(PREFIX + "body");
    const len = state.doc.length;
    for (const userEvent of ["input.type.compose", "undo", "redo"]) {
      const tr = state.update({ changes: { from: 0, to: len, insert: "k" }, userEvent });
      expect(tr.state.sliceDoc()).toBe(PREFIX + "body");
    }
    const meta = "---\nid: X\npinned: true\n---\n";
    const tr = state.update({
      changes: { from: 0, to: PREFIX.length, insert: meta },
      annotations: [prefixReplace.of(true), Transaction.addToHistory.of(false)],
    });
    expect(tr.state.sliceDoc()).toBe(meta + "body");
  });

  it("keeps CRLF bytes exact (positions count a separator as one)", () => {
    const crlf = PREFIX.replace(/\n/g, "\r\n");
    const { state, lock } = make(crlf + "a\r\nb", "\r\n");
    expect(lock).toBe(PREFIX.length);
    const tr = state.update({
      changes: { from: 0, to: state.doc.length, insert: state.toText("x\r\ny") },
      userEvent: "input.paste",
    });
    expect(tr.state.sliceDoc()).toBe(crlf + "x\r\ny");
  });
});
