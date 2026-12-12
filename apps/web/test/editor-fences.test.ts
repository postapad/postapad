// Code fences typed in every mode (docs/FORMAT.md §2.4 E-5, E-6, E-7): the pending opening fence, Enter closing it,
// leaving it undecided in rich text mode, the typed closing fence, the IME line break, and the decorations that are
// only mapped while a fence is pending. Korean text and CRLF notes included.
import { describe, expect, it } from "vitest";
import { EditorSelection, EditorState, type Extension } from "@codemirror/state";
import { history, isolateHistory, redo, undo } from "@codemirror/commands";
import type { DecorationSet } from "@codemirror/view";
import type { Tree } from "@lezer/common";
import { docText, documentFor, editToChanges, viewText } from "../src/editor/doc-text";
import {
  focusEffect,
  labelsExtension,
  markdownLanguage,
  previewField,
  type PreviewCtx,
} from "../src/editor/cm-extensions";
import { fullModeExtensions, fullModeField } from "../src/editor/full/full-extension";
import {
  fenceEscapeSpec,
  fullEditRules,
  hiddenRanges,
  typedSpec,
} from "../src/editor/full/edit-rules-extension";
import { typedClosingFence, typedInsert } from "../src/editor/full/edit-rules";
import { autoClosers, fencePending, fenceTyping } from "../src/editor/fence-typing";
import { continueList } from "../src/editor/formatting";
import { markdownParser } from "../src/editor/markdown";

const CTX: PreviewCtx = { composing: false };
const FIELD = fullModeField(CTX);

function full(text: string, at = -1, ctx: PreviewCtx = CTX): EditorState {
  const { doc, extension } = documentFor(text);
  return EditorState.create({
    doc,
    selection: EditorSelection.cursor(at < 0 ? doc.length : at),
    extensions: [
      extension,
      history(),
      markdownLanguage,
      labelsExtension([]),
      fullModeExtensions(FIELD),
      fullEditRules(ctx, FIELD),
    ],
  });
}

/** Markdown mode: no edit rules, the fence typing extension as the editor loads it. */
function plain(text: string, at = -1, extra: Extension = []): EditorState {
  const { doc, extension } = documentFor(text);
  return EditorState.create({
    doc,
    selection: EditorSelection.cursor(at < 0 ? doc.length : at),
    extensions: [extension, history(), markdownLanguage, labelsExtension([]), fenceTyping, extra],
  });
}

/** One typed character: the rich text input handler when it applies, else CodeMirror's insertion. */
function type1(state: EditorState, ch: string): EditorState {
  const { from, to } = state.selection.main;
  const spec = typedSpec(state, from, to, ch) ?? {
    changes: { from, to, insert: ch },
    selection: EditorSelection.cursor(from + ch.length),
    userEvent: "input.type",
  };
  return state.update(spec).state;
}
const type = (state: EditorState, s: string) => Array.from(s).reduce(type1, state);

/** Enter as the typing-key handler does it: continueList, else CodeMirror's plain newline. */
function enter(state: EditorState): EditorState {
  const edit = continueList(viewText(state), state.selection.main);
  if (edit)
    return state.update({
      changes: editToChanges(state, edit),
      selection: EditorSelection.cursor(edit.selFrom),
      annotations: isolateHistory.of("full"),
      userEvent: "input.format",
    }).state;
  return newline(state);
}

/** A bare line break at the caret (CodeMirror's insertNewline, or what an IME delivers after compositionend). */
function newline(state: EditorState): EditorState {
  return state.update(state.replaceSelection("\n"), { userEvent: "input" }).state;
}

const select = (s: EditorState, at: number) =>
  s.update({ selection: EditorSelection.cursor(at), userEvent: "select" }).state;
const undoOnce = (s: EditorState) => {
  let out = s;
  undo({ state: s, dispatch: (tr) => (out = tr.state) });
  return out;
};
const redoOnce = (s: EditorState) => {
  let out = s;
  redo({ state: s, dispatch: (tr) => (out = tr.state) });
  return out;
};

function nodes(text: string): string[] {
  const out: string[] = [];
  const tree: Tree = markdownParser.parse(text);
  tree.iterate({ enter: (n) => void out.push(n.name) });
  return out;
}

describe("typing a code fence in rich text mode", () => {
  it("``` Enter code Enter ``` stores one closed block", () => {
    let st = type(full(""), "```");
    expect(docText(st)).toBe("```");
    expect(fencePending(st)).not.toBeNull();
    st = enter(st);
    expect(docText(st)).toBe("```\n\n```");
    expect(st.selection.main.head).toBe(4);
    st = type(st, "코드 code");
    st = enter(st); // inside the block: a plain line break
    st = type(st, "```"); // E-7: joins the closing fence Enter inserted
    expect(docText(st)).toBe("```\n코드 code\n```\n");
    expect(st.selection.main.head).toBe(docText(st).length); // on a new line after the closing fence
    expect(docText(type(st, "뒤"))).toBe("```\n코드 code\n```\n뒤"); // typed outside the block
    const n = nodes(docText(st));
    expect(n).toContain("FencedCode");
    expect(n).not.toContain("InlineCode");
    expect(n).not.toContain("Escape");
    // One undo step brings back the typed run on its own line.
    expect(docText(undoOnce(st))).toBe("```\n코드 code\n``\n```");
    expect(docText(redoOnce(undoOnce(st)))).toBe("```\n코드 code\n```\n"); // and redo brings the new line back
    const mid = type(enter(type(enter(type(full("앞\n\n뒤", 2), "```")), "x")), "```");
    expect(docText(mid)).toBe("앞\n```\nx\n```\n\n뒤");
    expect(docText(redoOnce(undoOnce(mid)))).toBe("앞\n```\nx\n```\n\n뒤");
  });
  it("keeps the info string, and works with tildes, quotes and CRLF", () => {
    const flow = (st: EditorState, open: string, close: string) =>
      docText(type(enter(type(enter(type(st, open)), "x = 1")), close));
    expect(flow(full(""), "```js", "```")).toBe("```js\nx = 1\n```\n");
    expect(flow(full(""), "```파이썬", "```")).toBe("```파이썬\nx = 1\n```\n");
    expect(flow(full(""), "~~~", "~~~")).toBe("~~~\nx = 1\n~~~\n");
    expect(flow(full("앞\r\n"), "```", "```")).toBe("앞\r\n```\r\nx = 1\r\n```\r\n");
    expect(flow(full("> 인용\n> "), "```", "> ```")).toBe("> 인용\n> ```\n> x = 1\n> ```\n> ");
  });
  it("Enter writes the same bytes in Markdown mode (E-5)", () => {
    for (const before of ["", "앞\r\n", "> "]) {
      const a = docText(enter(type(full(before), "```py")));
      const b = docText(enter(type(plain(before), "```py")));
      expect(a).toBe(b);
    }
  });
  it("Enter above a closing fence only breaks the line", () => {
    const st = enter(full("```\ncode\n```", 3));
    expect(docText(st)).toBe("```\n\ncode\n```");
  });
  it("leaving an undecided fence escapes its whole run", () => {
    const left = (st: EditorState) => docText(select(st, 0));
    expect(left(type(full("앞\n"), "```"))).toBe("앞\n\\`\\`\\`");
    expect(left(type(full("앞\n"), "```js"))).toBe("앞\n\\`\\`\\`js");
    expect(left(type(full("앞\r\n"), "~~~"))).toBe("앞\r\n\\~\\~\\~");
    expect(nodes("앞\n\\`\\`\\`\n뒤 ``x``")).not.toContain("FencedCode");
    // Esc and focus loss decide the same way; the caret stays where it was.
    const esc = type(full("앞\n"), "```");
    const spec = fenceEscapeSpec(esc);
    expect(spec).not.toBeNull();
    const afterEsc = esc.update(spec ?? {}).state;
    expect(docText(afterEsc)).toBe("앞\n\\`\\`\\`");
    expect(afterEsc.selection.main.head).toBe(afterEsc.doc.length);
    const blur = type(full("앞\n"), "```");
    expect(docText(blur.update({ effects: focusEffect.of(false) }).state)).toBe("앞\n\\`\\`\\`");
  });
  it("moving within the line keeps it pending; Backspace ends it without an escape", () => {
    let st = type(full(""), "```js");
    st = select(st, 3);
    expect(fencePending(st)).not.toBeNull();
    st = select(st, 5);
    expect(docText(enter(st))).toBe("```js\n\n```");
    const back = type(full("앞\n"), "```");
    const bs = back.update({
      changes: { from: back.doc.length - 1, to: back.doc.length },
      userEvent: "delete.backward",
    }).state;
    expect(fencePending(bs)).toBeNull();
    expect(docText(select(bs, 0))).toBe("앞\n``");
  });
  it("a backtick in the info string escapes the run, then is typed as usual", () => {
    const st = type(full(""), "```a`");
    expect(docText(st)).toBe("\\`\\`\\`a`");
    expect(fencePending(st)).toBeNull();
    expect(docText(type(full(""), "~~~a`"))).toBe("~~~a`"); // allowed after tildes
  });
  it("a longer run stays pending; an existing fence line never becomes pending", () => {
    const st = type(full(""), "````");
    expect(fencePending(st)).not.toBeNull();
    expect(docText(enter(st))).toBe("````\n\n````");
    const existing = type(full("```\ncode\n```", 3), "j");
    expect(fencePending(existing)).toBeNull();
    expect(docText(select(existing, 6))).toBe("```j\ncode\n```");
    // Inside a code block the run is plain text (a closing fence).
    expect(fencePending(type(full("```\ncode\n"), "```"))).toBeNull();
  });
  it("an IME line break after a composed info string closes the fence once", () => {
    const ctx: PreviewCtx = { composing: false };
    let st = type(full("", 0, ctx), "```");
    ctx.composing = true;
    const start = st.selection.main.head;
    for (const part of ["ㅍ", "파", "파ㅇ", "파이"]) {
      st = st.update({
        changes: { from: start, to: st.selection.main.head, insert: part },
        selection: EditorSelection.cursor(start + part.length),
        userEvent: "input.type.compose",
      }).state;
    }
    ctx.composing = false;
    expect(docText(st)).toBe("```파이");
    expect(fencePending(st)).not.toBeNull();
    st = newline(st); // compositionend, then the line break as ordinary input
    expect(docText(st)).toBe("```파이\n\n```");
    expect(st.selection.main.head).toBe(6);
    expect(autoClosers(st)).toEqual([7]);
  });
  it("the IME line break also works in Markdown mode, never during a composition", () => {
    expect(docText(newline(type(plain(""), "```")))).toBe("```\n\n```");
    const compose = type(plain(""), "```").update({
      changes: { from: 3, insert: "\n" },
      userEvent: "input.type.compose",
    }).state;
    expect(docText(compose)).toBe("```\n");
  });
});

describe("E-7 typed closing fence (pure)", () => {
  it("joins only the closing fence Enter inserted", () => {
    const text = "```\ncode\n``\n```";
    const r = typedClosingFence(text, 11, 11, "`", [12]);
    expect(r?.changes).toEqual([
      { from: 8, to: 11, insert: "" },
      { from: 15, to: 15, insert: "\n" },
    ]);
    expect(r?.cursor).toBe(13); // start of the new line after the closing fence
    expect(typedClosingFence(text, 11, 11, "`", [])).toBeNull(); // not tracked
    expect(typedClosingFence(text, 11, 11, "~", [12])).toBeNull();
    expect(typedClosingFence("```\ncode\n`\n```", 10, 10, "`", [11])).toBeNull(); // run too short
    expect(typedClosingFence("```\nx``\n```", 7, 7, "`", [8])).toBeNull(); // not a fence line
  });
  it("puts the caret on the line after the closing fence: an empty one, or a new one", () => {
    // `|` marks the caret, right before the backtick that completes the run; the next line is the closer.
    const at = (marked: string) => {
      const from = marked.indexOf("|");
      const text = marked.slice(0, from) + marked.slice(from + 1);
      const r = typedClosingFence(text, from, from, "`", [text.indexOf("\n", from) + 1]);
      if (!r) return null;
      let out = text;
      for (const c of [...r.changes].reverse())
        out = out.slice(0, c.from) + c.insert + out.slice(c.to);
      return out.slice(0, r.cursor) + "|" + out.slice(r.cursor);
    };
    // An empty next line takes the caret; nothing is inserted.
    expect(at("```\nx\n``|\n```\n\n뒤")).toBe("```\nx\n```\n|\n뒤");
    expect(at("```\nx\n``|\n```\n  \n뒤")).toBe("```\nx\n```\n  |\n뒤");
    // A next line with text: a new line before it.
    expect(at("```\nx\n``|\n```\n**뒤**")).toBe("```\nx\n```\n|\n**뒤**");
    // Quote markers and list indentation carry over, so the new line stays in the quote or item.
    expect(at("> ```\n> x\n> ``|\n> ```")).toBe("> ```\n> x\n> ```\n> |");
    expect(at("> ```\n> x\n> ``|\n> ```\n>\n> 뒤")).toBe("> ```\n> x\n> ```\n>|\n> 뒤");
    expect(at("- a\n  ```\n  x\n  ``|\n  ```\n- b")).toBe("- a\n  ```\n  x\n  ```\n  |\n- b");
  });
  it("the pure E-6 rule keeps the third backtick pending", () => {
    const r = typedInsert("``", 2, 2, "`");
    expect(r?.changes).toEqual([{ from: 2, to: 2, insert: "`" }]);
    expect(r?.pending?.kind).toBe("fence");
    expect(r?.pending?.run).toEqual({ from: 0, to: 3, ch: "`" });
  });
});

describe("decorations while a fence is pending", () => {
  const text = "앞\n\n**굵게** 뒤\n";
  it("rich text: the lines below keep their decorations until the fence is decided", () => {
    const st0 = full(text, 2);
    const hiddenBelow = (st: EditorState) =>
      hiddenRanges(st, FIELD).filter((r) => r.from >= st.doc.line(3).from).length;
    expect(hiddenBelow(st0)).toBeGreaterThan(0);
    const st2 = type(st0, "``");
    const before = st2.field(FIELD).deco;
    const st3 = type1(st2, "`");
    expect(fencePending(st3)).not.toBeNull();
    // Mapped, not rebuilt: the same ranges shifted by one character.
    const shifted: string[] = [];
    before.between(0, st2.doc.length, (f, t) => void shifted.push(`${f + 1}-${t + 1}`));
    const now: string[] = [];
    st3.field(FIELD).deco.between(0, st3.doc.length, (f, t) => void now.push(`${f}-${t}`));
    expect(now).toEqual(shifted);
    expect(hiddenBelow(st3)).toBe(hiddenBelow(st0));
    // Decided by leaving: escaped, rebuilt, the bold text is still bold.
    const left = select(st3, 0);
    expect(docText(left)).toBe("앞\n\\`\\`\\`\n**굵게** 뒤\n");
    expect(hiddenBelow(left)).toBeGreaterThan(0);
  });
  it("formatted: the preview field is mapped while pending and rebuilt after", () => {
    const ctx: PreviewCtx = { composing: false };
    const preview = previewField(ctx);
    const st0 = plain(text, 2, preview);
    const st2 = type(st0, "``");
    const st3 = type1(st2, "`");
    expect(fencePending(st3)).not.toBeNull();
    const ranges = (d: DecorationSet, len: number) => {
      const out: string[] = [];
      d.between(0, len, (f, t) => void out.push(`${f}-${t}`));
      return out;
    };
    expect(ranges(st3.field(preview), st3.doc.length)).toEqual(
      ranges(st2.field(preview), st2.doc.length).map((r) => {
        const [f, t] = r.split("-").map(Number) as [number, number];
        return `${f + (f >= 4 ? 1 : 0)}-${t + (t >= 4 ? 1 : 0)}`;
      }),
    );
    // Leaving the line in Formatted mode keeps the text (plain editing) and rebuilds.
    const left = select(st3, 0);
    expect(docText(left)).toBe("앞\n```\n**굵게** 뒤\n");
    expect(fencePending(left)).toBeNull();
    expect(left.field(preview)).not.toBe(st3.field(preview));
  });
});
