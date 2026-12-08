// Live-session binding, the parts without the CRDT library: editor position ↔ stored offset (CRLF counts two),
// change boundaries that never cut a CR LF or a surrogate pair, local transactions → body changes, body changes →
// editor changes with exact endings, the IME queue and undo grouping. EditorState only (no DOM).
import { isolateHistory } from "@codemirror/commands";
import { EditorSelection, EditorState, type TransactionSpec } from "@codemirror/state";
import { describe, expect, it } from "vitest";
import { docText, documentFor, replaceExact, toLineView } from "../src/editor/doc-text";
import { lockFilter } from "../src/editor/prefix-lock";
import { ImeQueue } from "../src/editor/collab/ime-queue";
import {
  PositionMap,
  diffBounds,
  diffOp,
  editorBody,
  isLineStart,
  localOps,
  remoteChanges,
  type BodyOp,
} from "../src/editor/collab/position-map";
import { UndoGrouping } from "../src/editor/collab/undo";

const stateOf = (text: string, lock = 0) => {
  const { doc, extension } = documentFor(text);
  return EditorState.create({
    doc,
    extensions: [extension, EditorState.transactionFilter.of((tr) => lockFilter(tr, lock))],
  });
};

/** Applies body ops (ascending, offsets before them) to a string. */
function applyOps(s: string, ops: readonly BodyOp[]): string {
  let out = s;
  for (let i = ops.length - 1; i >= 0; i--) {
    const op = ops[i]!;
    out = out.slice(0, op.from) + op.insert + out.slice(op.to);
  }
  return out;
}

/** A local change on `text` (lock = editor length of the prefix): the body ops must turn the old body into the new. */
function localRoundTrip(text: string, prefix: string, spec: TransactionSpec) {
  const lock = toLineView(prefix).length;
  const state = stateOf(text, lock);
  const tr = state.update(spec);
  const ops = localOps(tr, lock, tr.changes.mapPos(lock, -1));
  const before = editorBody(state, lock);
  const after = editorBody(tr.state, tr.changes.mapPos(lock, -1));
  expect(applyOps(before, ops)).toBe(after);
  for (const op of ops) {
    expect(before.slice(op.from - 1, op.from + 1)).not.toBe("\r\n");
    expect(before.slice(op.to - 1, op.to + 1)).not.toBe("\r\n");
  }
  return { ops, after: docText(tr.state) };
}

/** Remote ops applied to an editor showing `text`: the editor must show exactly the new bytes afterwards. */
function remoteRoundTrip(text: string, lock: number, ops: readonly BodyOp[]) {
  const state = stateOf(text, lock);
  const body = editorBody(state, lock);
  const want = applyOps(body, ops);
  const spec = remoteChanges(state, lock, ops);
  const next = spec ? state.update({ changes: spec.changes, effects: spec.effects }).state : state;
  expect(editorBody(next, lock)).toBe(want);
  expect(docText(next)).toBe(docText(state).slice(0, text.length - body.length) + want);
  return next;
}

describe("PositionMap", () => {
  const text = "a\r\nb\nc\rd\r\n\r\n한😀\r\nend";
  const state = stateOf(text);
  const map = new PositionMap(state);

  it("maps every editor position to its stored offset and back", () => {
    expect(map.storedLength).toBe(text.length);
    for (let pos = 0; pos <= state.doc.length; pos++) {
      const off = map.stored(pos);
      expect(map.pos(off)).toBe(pos);
      expect(toLineView(text.slice(0, off)).length).toBe(pos);
    }
  });

  it("puts an offset between CR and LF at the end of its line", () => {
    expect(map.pos(2)).toBe(1); // "a" | "\r" | "\n"
  });

  it("slices exact bytes, breaks included up to the next line start", () => {
    for (let a = 0; a <= state.doc.length; a++)
      for (let b = a; b <= state.doc.length; b++)
        expect(map.slice(a, b)).toBe(text.slice(map.stored(a), map.stored(b)));
  });

  it("reads single stored units, inside breaks too", () => {
    for (let i = 0; i < text.length; i++) expect(map.charAt(i)).toBe(text.charAt(i));
    expect(map.charAt(text.length)).toBe("");
  });

  it("is the identity for LF-only text", () => {
    const m = new PositionMap(stateOf("x\ny\n\nz"));
    expect(m.stored(4)).toBe(4);
    expect(m.pos(5)).toBe(5);
  });
});

describe("diffBounds", () => {
  it("knows line starts under LF, CRLF and lone CR", () => {
    expect(isLineStart("a\r\nb", 2)).toBe(false);
    expect(isLineStart("a\r\nb", 3)).toBe(true);
    expect(isLineStart("a\rb", 2)).toBe(true);
    expect(isLineStart("a\nb", 2)).toBe(true);
    expect(isLineStart("ab", 1)).toBe(false);
  });

  it("never ends the common prefix between CR and LF", () => {
    expect(diffBounds("a\r\nb", "a\rxb")).toEqual({ p: 1, q: 1 });
    expect(diffOp("a\r\nb", "a\r\n\r\nb")).toEqual({ from: 3, to: 3, insert: "\r\n" });
  });

  it("never starts the common suffix between CR and LF", () => {
    const op = diffOp("x\nb", "x\r\nb")!;
    expect(op.insert.startsWith("\n")).toBe(false);
    expect(applyOps("x\nb", [op])).toBe("x\r\nb");
  });

  it("never cuts a surrogate pair", () => {
    const op = diffOp("😀", "😃")!;
    expect(op).toEqual({ from: 0, to: 2, insert: "😃" });
    const op2 = diffOp("a😀b", "a😀😀b")!;
    expect(applyOps("a😀b", [op2])).toBe("a😀😀b");
    expect(op2.from % 2).toBe(1);
  });
});

describe("localOps", () => {
  it("sends typed Korean and emoji on a CRLF note", () => {
    const { ops } = localRoundTrip("ab\r\ncd\r\n", "", { changes: { from: 1, insert: "한😀" } });
    expect(ops).toEqual([{ from: 1, to: 1, insert: "한😀" }]);
  });

  it("sends a new break with the region's ending", () => {
    const { ops } = localRoundTrip("ab\r\ncd\r\n", "", {
      changes: { from: 1, insert: "\n" },
      userEvent: "input",
    });
    expect(ops).toEqual([{ from: 1, to: 1, insert: "\r\n" }]);
  });

  it("offsets are body offsets after a CRLF prefix", () => {
    const prefix = "---\r\nid: x\r\n---\r\n";
    const text = `${prefix}one\r\ntwo\r\n`;
    const lock = toLineView(prefix).length;
    const { ops } = localRoundTrip(text, prefix, { changes: { from: lock + 5, insert: "!" } });
    expect(ops).toEqual([{ from: 6, to: 6, insert: "!" }]);
  });

  it("sends the merge guard's ending change (lone CR, empty line, LF)", () => {
    // "a\r" + "b\n": deleting "b" leaves an empty line between a lone CR and an LF; the guard makes that LF a CRLF.
    const { ops, after } = localRoundTrip("a\rb\nc", "", {
      changes: { from: 2, to: 3 },
      userEvent: "delete.backward",
    });
    expect(after).toBe("a\r\r\nc");
    expect(applyOps("a\rb\nc", ops)).toBe("a\r\r\nc");
  });

  it("sends an exact paste and several changes in one transaction", () => {
    const ex = replaceExact(0, 0, "x\r\ny");
    localRoundTrip("l1\nl2\nl3\n", "", { changes: ex.changes, effects: ex.effects });
    localRoundTrip("l1\r\nl2\r\nl3\r\n", "", {
      changes: [
        { from: 0, insert: "A" },
        { from: 6, to: 8, insert: "B\nC" },
      ],
    });
  });

  it("sends endings that an effect changed outside the changed lines", () => {
    // replaceExact's ending effect addresses a break by position; one placed past the change still reaches the body.
    const state = stateOf("a\nb\nc\n");
    // Effect only (its positions are in the new document "xa\nb\nc\n"): the break after "b" becomes CRLF.
    const far = replaceExact(4, 4, "\r\n");
    const tr = state.update({ changes: { from: 0, insert: "x" }, effects: far.effects });
    expect(docText(tr.state)).toBe("xa\nb\r\nc\n");
    const ops = localOps(tr, 0, 0);
    expect(applyOps("a\nb\nc\n", ops)).toBe(docText(tr.state));
  });

  it("never touches the prefix, also on the line a BOM-only prefix shares with the body", () => {
    const { ops } = localRoundTrip("\uFEFFbody\r\n", "\uFEFF", {
      changes: { from: 1, insert: "X" },
    });
    expect(ops).toEqual([{ from: 0, to: 0, insert: "X" }]);
  });
});

describe("remoteChanges", () => {
  it("applies Korean, emoji and CRLF breaks exactly", () => {
    remoteRoundTrip("ab\r\ncd\r\n", 0, [{ from: 1, to: 1, insert: "한\r\n😀" }]);
  });

  it("handles an insert that lands between CR and LF", () => {
    const next = remoteRoundTrip("ab\r\ncd", 0, [{ from: 3, to: 3, insert: "x" }]);
    expect(docText(next)).toBe("ab\rx\ncd");
    expect(next.doc.lines).toBe(3);
  });

  it("handles an LF that lands right after a lone CR (they become one CRLF)", () => {
    const next = remoteRoundTrip("ab\rcd", 0, [{ from: 3, to: 3, insert: "\n" }]);
    expect(docText(next)).toBe("ab\r\ncd");
    expect(next.doc.lines).toBe(2);
  });

  it("handles a delete that joins a lone CR with a following LF", () => {
    const next = remoteRoundTrip("a\rX\nb", 0, [{ from: 2, to: 3, insert: "" }]);
    expect(docText(next)).toBe("a\r\nb");
    expect(next.doc.lines).toBe(2);
  });

  it("changes only the differing middle of a line (a caret elsewhere on it stays)", () => {
    const state = stateOf("hello world\r\n").update({ selection: EditorSelection.cursor(9) }).state;
    const spec = remoteChanges(state, 0, [{ from: 0, to: 0, insert: ">" }])!;
    const next = state.update({ changes: spec.changes, effects: spec.effects }).state;
    expect(docText(next)).toBe(">hello world\r\n");
    expect(next.selection.main.head).toBe(10);
  });

  it("applies several separate changes in one transaction", () => {
    remoteRoundTrip("a\r\nb\r\nc\r\nd\r\ne\r\n", 0, [
      { from: 0, to: 1, insert: "A" },
      { from: 9, to: 9, insert: "\n" },
      { from: 12, to: 15, insert: "" },
    ]);
  });

  it("keeps the prefix and the BOM line intact", () => {
    const prefix = "---\nid: x\n---\n";
    remoteRoundTrip(`${prefix}body\r\n`, toLineView(prefix).length, [
      { from: 0, to: 0, insert: "new\r\n" },
    ]);
    remoteRoundTrip("\uFEFFbody", 1, [{ from: 0, to: 4, insert: "x\r\ny" }]);
  });

  it("changes only an ending when the line view is the same", () => {
    const next = remoteRoundTrip("a\nb\n", 0, [{ from: 1, to: 2, insert: "\r\n" }]);
    expect(docText(next)).toBe("a\r\nb\n");
  });
});

describe("ImeQueue", () => {
  it("runs at once outside a composition and in order after one", () => {
    let composing = false;
    const q = new ImeQueue(() => composing);
    const seen: number[] = [];
    q.run(() => seen.push(1));
    composing = true;
    q.run(() => seen.push(2));
    q.run(() => seen.push(3));
    expect(seen).toEqual([1]);
    expect(q.size).toBe(2);
    q.drain(); // still composing: nothing
    expect(seen).toEqual([1]);
    composing = false;
    q.run(() => seen.push(4)); // waits behind 2 and 3
    expect(seen).toEqual([1, 2, 3, 4]);
    expect(q.size).toBe(0);
  });

  it("runs work queued by a running item after it, and stops when a composition starts", () => {
    let composing = false;
    const q = new ImeQueue(() => composing);
    const seen: string[] = [];
    composing = true;
    q.run(() => {
      seen.push("a");
      q.run(() => seen.push("a2"));
      composing = true;
    });
    q.run(() => seen.push("b"));
    composing = false;
    q.drain();
    expect(seen).toEqual(["a"]);
    composing = false;
    q.drain();
    expect(seen).toEqual(["a", "b", "a2"]);
  });
});

describe("UndoGrouping", () => {
  const s0 = EditorState.create({ doc: "" });
  it("joins continuous typing and starts a new step for a jump, a delete or a command", () => {
    const g = new UndoGrouping();
    let s = s0;
    const step = (spec: TransactionSpec) => {
      const tr = s.update(spec);
      s = tr.state;
      return g.next(tr);
    };
    expect(step({ changes: { from: 0, insert: "a" }, userEvent: "input.type" })).toBe(true);
    expect(step({ changes: { from: 1, insert: "b" }, userEvent: "input.type" })).toBe(false);
    expect(step({ changes: { from: 2, insert: "하" }, userEvent: "input.type.compose" })).toBe(
      false,
    );
    expect(
      step({ changes: { from: 2, to: 3, insert: "한" }, userEvent: "input.type.compose" }),
    ).toBe(false);
    expect(step({ changes: { from: 0, insert: "x" }, userEvent: "input.type" })).toBe(true); // jumped
    expect(step({ changes: { from: 0, to: 1 }, userEvent: "delete.backward" })).toBe(true);
    expect(step({ changes: { from: 2, to: 3 }, userEvent: "delete.backward" })).toBe(true);
    expect(step({ changes: { from: 1, to: 2 }, userEvent: "delete.backward" })).toBe(false);
    expect(
      step({
        changes: { from: 0, insert: "**" },
        userEvent: "input.format",
        annotations: isolateHistory.of("full"),
      }),
    ).toBe(true);
    expect(step({ changes: { from: 2, insert: "y" }, userEvent: "input.type" })).toBe(true); // after a command
  });

  it("moves the join point through remote changes", () => {
    const g = new UndoGrouping();
    let s = EditorState.create({ doc: "abc" });
    const tr1 = s.update({ changes: { from: 3, insert: "d" }, userEvent: "input.type" });
    s = tr1.state;
    expect(g.next(tr1)).toBe(true);
    const remote = s.update({ changes: { from: 0, insert: "REMOTE " } });
    s = remote.state;
    g.map(remote.changes);
    const tr2 = s.update({ changes: { from: 11, insert: "e" }, userEvent: "input.type" });
    expect(g.next(tr2)).toBe(false);
  });
});
