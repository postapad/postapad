// Full-mode edit rules E-1..E-6 (docs/FORMAT.md "Full-mode editing"): the pure rules and the editor extension, on
// EditorState with the editor's document model (doc-text.ts: exact LF / CRLF / lone-CR line endings). Every rule
// is checked with Korean text and on CRLF and lone-CR notes; no rule runs during an IME composition.
import { describe, expect, it } from "vitest";
import {
  EditorSelection,
  EditorState,
  type StateCommand,
  type TransactionSpec,
} from "@codemirror/state";
import type { Command } from "@codemirror/view";
import { deleteCharBackward, deleteCharForward, history, redo, undo } from "@codemirror/commands";
import { docText, documentFor, editToChanges, viewText } from "../src/editor/doc-text";
import { labelsExtension, markdownLanguage, type PreviewCtx } from "../src/editor/cm-extensions";
import { fullModeExtensions, fullModeField, typingDash } from "../src/editor/full/full-extension";
import { computeFullPreview } from "../src/editor/full/full-model";
import {
  adjustDeletion,
  backspaceBlockPrefix,
  caretTarget,
  deleteTarget,
  formatExit,
  hiddenBy,
  typedInsert,
  type PendingMarker,
  type TextChange,
} from "../src/editor/full/edit-rules";
import {
  deleteKeySpec,
  fullEditRules,
  hiddenRanges,
  typedSpec,
} from "../src/editor/full/edit-rules-extension";
import { cellChange, parseTable } from "../src/editor/full/table";
import { applyFormat, type FormatKind } from "../src/editor/formatting";

const CTX: PreviewCtx = { composing: false };
const FIELD = fullModeField(CTX);

/** A full-mode editor state as CmEditor builds it (Markdown language, rules included), caret at `at`. */
function full(text: string, at = 0, ctx: PreviewCtx = CTX) {
  const { doc, extension } = documentFor(text);
  const field = ctx === CTX ? FIELD : fullModeField(ctx);
  return EditorState.create({
    doc,
    selection: EditorSelection.cursor(at),
    extensions: [
      extension,
      history(),
      markdownLanguage,
      labelsExtension([]),
      fullModeExtensions(field),
      fullEditRules(ctx, field),
    ],
  });
}

/** A Markdown-mode state (no rules). */
function plain(text: string) {
  const { doc, extension } = documentFor(text);
  return EditorState.create({ doc, extensions: [extension, history()] });
}

// Like CodeMirror's own state-only commands: they need no view, so a bare state + dispatch is enough.
const run = (state: EditorState, cmd: StateCommand | Command) => {
  let out = state;
  (cmd as StateCommand)({
    state,
    dispatch: (tr) => (out = (tr as unknown as { state: EditorState }).state),
  });
  return out;
};

/** Type one character like the editor: the E-6 input handler, else CodeMirror's own insertion. */
function type1(state: EditorState, ch: string): EditorState {
  const { from, to } = state.selection.main;
  const spec: TransactionSpec = typedSpec(state, from, to, ch) ?? {
    changes: { from, to, insert: ch },
    selection: EditorSelection.cursor(from + ch.length),
    userEvent: "input.type",
  };
  return state.update(spec).state;
}
const type = (state: EditorState, s: string) => Array.from(s).reduce(type1, state);

/** Backspace / Delete like the editor: the full-mode key, else CodeMirror's command (atomic ranges included). */
function key(state: EditorState, forward: boolean): EditorState {
  const spec = deleteKeySpec(state, forward, FIELD);
  if (spec) return spec.changes ? state.update(spec).state : state;
  return run(state, forward ? deleteCharForward : deleteCharBackward);
}
const backspace = (s: EditorState) => key(s, false);
const del = (s: EditorState) => key(s, true);
const select = (s: EditorState, from: number, to = from) =>
  s.update({ selection: EditorSelection.single(from, to) }).state;
const apply = (text: string, c: TextChange) => text.slice(0, c.from) + c.insert + text.slice(c.to);

describe("E-1 caret side at a hidden closing marker", () => {
  it("bold, italic and strike are inclusive: a caret at their end goes inside the closing marker", () => {
    const t = "**굵게** 다음";
    expect(caretTarget(t, 6, 0)).toBe(4); // click / Home-End / setSelection after the bold
    expect(caretTarget(t, 6, 9)).toBe(4); // ArrowLeft from outside
    expect(caretTarget(t, 6, 4)).toBe(6); // ArrowRight at the edge leaves the bold
    expect(caretTarget(t, 6, 6)).toBe(6); // not moved: keeps its side
    expect(caretTarget("~~취소~~", 6, 0)).toBe(4);
    expect(caretTarget("*기울임*", 5, 0)).toBe(4);
    // Through every closing marker ending there.
    expect(caretTarget("***둘다***", 8, 0)).toBe(5);
    expect(caretTarget("***둘다***", 8, 5)).toBe(8);
  });
  it("code spans and links are not inclusive: a caret at the end of their text goes outside", () => {
    expect(caretTarget("`코드` 끝", 3, 0)).toBe(4);
    expect(caretTarget("`코드` 끝", 3, 4)).toBe(3); // ArrowLeft from outside enters the code
    expect(caretTarget("[링크](https://e.com) 끝", 3, 0)).toBe(19);
    expect(caretTarget("[링크](https://e.com) 끝", 3, 19)).toBe(3);
    expect(caretTarget("plain text", 3, 0)).toBe(3);
  });
  it("never applies in the frontmatter", () => {
    const t = "---\ntitle: **x**\n---\n**y** z";
    expect(caretTarget(t, 16, 0)).toBe(16);
    expect(caretTarget(t, t.indexOf(" z"), 0)).toBe(t.indexOf(" z") - 2);
  });
  it("the editor applies it to selection moves, not while composing", () => {
    const st = full("**굵게** 다음\r\n끝\r\n");
    expect(select(st, 6).selection.main.head).toBe(4);
    expect(select(select(st, 4), 6).selection.main.head).toBe(6);
    const ctx = { composing: true };
    expect(select(full("**굵게** 다음", 0, ctx), 6).selection.main.head).toBe(6);
  });
  it("decides where an IME composition lands next to a hidden marker (CRLF kept)", () => {
    // [text, caret set by the app, stored text after composing 한글]
    const cases: [string, number, string][] = [
      ["**굵게** 다음\r\n끝\r\n", 6, "**굵게한글** 다음\r\n끝\r\n"],
      ["**굵게** 다음\r\n끝\r\n", 4, "**굵게한글** 다음\r\n끝\r\n"],
      ["[링크](https://e.com) 끝\r\n", 3, "[링크](https://e.com)한글 끝\r\n"],
      ["a\\*b 다음\r\n", 3, "a\\*한글b 다음\r\n"],
      ["> ~~취소~~ 끝\r\n", 8, "> ~~취소한글~~ 끝\r\n"],
    ];
    for (const [text, at, want] of cases) {
      const st = select(full(text), at);
      const head = st.selection.main.head;
      const composed = st.update({
        changes: { from: head, insert: "한글" },
        userEvent: "input.type.compose",
      }).state;
      expect(docText(composed), text).toBe(want);
    }
  });
  it("turning the format off at the end of its text moves the caret out, text unchanged", () => {
    expect(formatExit("**굵게** x", { from: 4, to: 4 }, "bold")).toBe(6);
    expect(formatExit("**굵게** x", { from: 3, to: 3 }, "bold")).toBeNull(); // mid-word: the command runs
    expect(formatExit("**굵게** x", { from: 4, to: 4 }, "italic")).toBeNull();
    expect(formatExit("~~취소~~", { from: 4, to: 4 }, "strike")).toBe(6);
    expect(formatExit("**굵게** x", { from: 2, to: 4 }, "bold")).toBeNull(); // a selection: the command runs
    // Bold around italic: leaving the bold also passes the inner closing marker.
    expect(formatExit("***둘다***", { from: 5, to: 5 }, "bold")).not.toBeNull();
    expect(formatExit("***둘다***", { from: 5, to: 5 }, "italic")).not.toBeNull();
  });
  it("turning the format on right after its text moves the caret back in, text unchanged", () => {
    expect(formatExit("**굵게** x", { from: 6, to: 6 }, "bold")).toBe(4);
    expect(formatExit("**굵게** x", { from: 6, to: 6 }, "italic")).toBeNull();
    expect(formatExit("~~취소~~", { from: 6, to: 6 }, "strike")).toBe(4);
    expect(formatExit("**굵게** x", { from: 7, to: 7 }, "bold")).toBeNull(); // not at its end: the command runs
    // Italic inside bold: entering the italic also passes the outer closing marker.
    expect(formatExit("**a *b***", { from: 9, to: 9 }, "italic")).toBe(6);
    expect(formatExit("**a *b***", { from: 9, to: 9 }, "bold")).toBe(7);
    // The editor keeps the caret where the command put it (E-1 does not move it back).
    const st = select(select(full("**굵게** x"), 4), 6);
    const back = formatExit(viewText(st), { from: 6, to: 6 }, "bold") ?? -1;
    expect(select(st, back).selection.main.head).toBe(4);
  });
});

describe("E-2 Backspace at the start of a block removes only its hidden prefix", () => {
  it("innermost first, indentation kept", () => {
    // [line, length of its hidden prefix (the caret goes right after it), line after Backspace]
    const cases: [string, number, string][] = [
      ["## 제목", 3, "제목"],
      ["> 인용", 2, "인용"],
      ["> > 안쪽", 4, "> 안쪽"],
      ["  - 항목", 4, "  항목"],
      ["1. 단계", 3, "단계"],
      ["- [ ] 할 일", 6, "- 할 일"],
      ["> - [x] 완료", 8, "> - 완료"],
      ["> ## 제목", 5, "> 제목"],
      ["- **굵게**", 4, "**굵게**"], // a hidden opening marker after the prefix
      ["- ", 2, ""],
    ];
    for (const [line, prefix, want] of cases) {
      const text = `앞\n\n${line}`;
      const st = full(text);
      const change = backspaceBlockPrefix(text, 3 + prefix, hiddenRanges(st, FIELD));
      expect(change, line).not.toBeNull();
      expect(apply(text, change!), line).toBe(`앞\n\n${want}`);
    }
  });
  it("does nothing elsewhere, in code blocks and in the frontmatter", () => {
    expect(backspaceBlockPrefix("plain text", 3)).toBeNull();
    expect(backspaceBlockPrefix("## 제목", 4)).toBeNull(); // not at the start of the text
    expect(backspaceBlockPrefix("```\n- x\n```", 6)).toBeNull();
    expect(backspaceBlockPrefix("---\nid: x\n---\n- a", 2)).toBeNull();
  });
  it("keeps every line ending (CRLF, lone CR) and is one undo step", () => {
    for (const nl of ["\r\n", "\r"]) {
      const text = `앞${nl}- [ ] 할 일${nl}## 제목${nl}뒤`;
      let st = backspace(full(text, 8));
      expect(docText(st)).toBe(`앞${nl}- 할 일${nl}## 제목${nl}뒤`);
      st = backspace(select(st, 11));
      expect(docText(st)).toBe(`앞${nl}- 할 일${nl}제목${nl}뒤`);
      expect(docText(run(st, undo))).toBe(`앞${nl}- 할 일${nl}## 제목${nl}뒤`);
    }
  });
});

describe("E-3 deleting next to hidden markers", () => {
  it("Backspace / Delete skip hidden markers and delete the visible character (grapheme clusters)", () => {
    const st = full("**bold** x");
    const h = hiddenRanges(st, FIELD);
    expect(deleteTarget("**bold** x", 8, false, h)).toEqual({ from: 5, to: 6, insert: "" });
    expect(deleteTarget("**bold** x", 0, true, h)).toEqual({ from: 2, to: 3, insert: "" });
    expect(deleteTarget("**bold** x", 5, false, h)).toBeNull(); // nothing hidden: the usual deletion
    const k = "**한글👍🏽**";
    expect(deleteTarget(k, k.length, false, hiddenRanges(full(k), FIELD))).toEqual({
      from: 4,
      to: k.length - 2,
      insert: "",
    });
    // At the line start after hidden openers: the line break before the line.
    const two = "앞\n**b**";
    expect(deleteTarget(two, 4, false, hiddenRanges(full(two), FIELD))).toEqual({
      from: 1,
      to: 2,
      insert: "",
    });
  });
  it("from outside the bold, Backspace deletes its last letter, not the marker", () => {
    const st = backspace(full("**굵게** 다음", 6));
    expect(docText(st)).toBe("**굵** 다음");
  });
  it("deleting the last character of an element removes its markers (never ****)", () => {
    expect(docText(backspace(full("x **b** y", 5)))).toBe("x  y");
    expect(docText(backspace(full("**b**", 5)))).toBe(""); // from outside
    expect(docText(del(full("~~취~~ 끝", 0)))).toBe(" 끝");
    expect(docText(backspace(full("x ***b*** y", 6)))).toBe("x  y");
    expect(docText(backspace(full("`c` d", 2)))).toBe(" d");
    const lines = backspace(full("앞\r\n**b**\r\n뒤", 5));
    expect(docText(lines)).toBe("앞\r\n\r\n뒤");
    expect(docText(run(lines, undo))).toBe("앞\r\n**b**\r\n뒤");
  });
  it("a selection deletion keeps a marker whose partner stays; typed text replaces in place", () => {
    const st = full("xx **bold** 끝");
    expect(docText(backspace(select(st, 0, 7)))).toBe("**ld** 끝");
    expect(docText(type(select(st, 0, 7), "Q"))).toBe("Q**ld** 끝");
    expect(docText(backspace(select(st, 7, 13)))).toBe("xx **bo**");
    // The whole element selected: it goes with its markers.
    expect(docText(backspace(select(st, 0, 11)))).toBe(" 끝");
    // A link whose text is deleted goes with its destination: "[](url)" would be invisible. Undo brings it back.
    const link = full("앞 [링크](https://e.com) 뒤");
    const gone = backspace(select(link, 3, 5));
    expect(docText(gone)).toBe("앞  뒤");
    expect(docText(run(gone, undo))).toBe("앞 [링크](https://e.com) 뒤");
    expect(docText(backspace(backspace(full("[ab](u) 끝", 7))))).toBe(" 끝"); // letter by letter, from outside
    expect(docText(backspace(select(full("![그림](a.png)"), 2, 4)))).toBe("");
    // Text typed over the link text keeps the link.
    expect(docText(type(select(link, 3, 5), "Q"))).toBe("앞 [Q](https://e.com) 뒤");
  });
  it("deleting everything between two elements of the same kind joins them (never a visible ****)", () => {
    expect(docText(backspace(full("**a** **b**", 8)))).toBe("**ab**");
    expect(docText(del(full("**a** **b**", 3)))).toBe("**ab**");
    expect(docText(backspace(full("*가* *나*", 5)))).toBe("*가나*");
    expect(docText(backspace(full("~~a~~ ~~b~~", 8)))).toBe("~~ab~~");
    expect(docText(backspace(full("`a` `b`", 5)))).toBe("`ab`");
    expect(docText(backspace(full("***a*** ***b***", 11)))).toBe("***ab***");
    expect(docText(backspace(select(full("**a** x **b**"), 5, 8)))).toBe("**ab**");
    // Across a line break (CRLF kept elsewhere); undo restores the bytes.
    const lines = backspace(full("**a**\r\n**b**\r\n끝", 8));
    expect(docText(lines)).toBe("**ab**\r\n끝");
    expect(docText(run(lines, undo))).toBe("**a**\r\n**b**\r\n끝");
    // Different kinds or markers stay two elements; links never join.
    expect(docText(backspace(full("**a** *b*", 7)))).toBe("**a***b*");
    expect(docText(backspace(full("*a* _b_", 5)))).toBe("*a*_b_");
    expect(docText(backspace(full("[a](u) [b](v)", 8)))).toBe("[a](u)[b](v)");
  });
  it("an escaped character goes with its hidden backslash; a hard break's backslash with its line break", () => {
    expect(docText(backspace(full("a\\*b", 3)))).toBe("ab");
    expect(docText(del(full("a\\*b", 1)))).toBe("ab");
    for (const nl of ["\n", "\r\n", "\r"])
      expect(docText(backspace(full(`a\\${nl}b`, 3)))).toBe("ab");
    // The backslash is kept when a selection ends between it and its character.
    expect(
      adjustDeletion("a\\*b", [{ from: 0, to: 2, insert: "" }], hiddenBy([{ from: 1, to: 2 }])),
    ).toEqual([{ from: 0, to: 1, insert: "" }]);
  });
  it("visible markers are ordinary text; composition is never adjusted", () => {
    expect(adjustDeletion("[x] y", [{ from: 0, to: 1, insert: "" }], hiddenBy([]))).toBeNull();
    const st = full("x **b** y", 5);
    const composed = st.update({
      changes: { from: 4, to: 5 },
      userEvent: "input.type.compose",
    }).state;
    expect(docText(composed)).toBe("x **** y");
  });
});

describe("E-4 a table cell edit replaces only the cell", () => {
  it("escapes pipes, turns line breaks into spaces, keeps padding and CRLF", () => {
    const text = "| 이름  | 수량 |\r\n|:------|----:|\r\n| 사과 |   3 |\r\n";
    const t = parseTable(text, 0, text.length - 2);
    const cell = t.rows[1]![1]!;
    const after = (v: string) => apply(text, cellChange(cell, v));
    expect(after("4|5")).toBe(text.replace("   3 |", "   4\\|5 |"));
    expect(after("한\r\n글\r끝")).toBe(text.replace("   3 |", "   한 글 끝 |"));
    // A typed backslash before a pipe is doubled, so the cell reads back exactly as typed.
    expect(after("a\\|b")).toBe(text.replace("   3 |", "   a\\\\\\|b |"));
    expect(after("a\\b")).toBe(text.replace("   3 |", "   a\\b |"));
  });
});

describe("E-5 commands write the same bytes in full and Markdown mode", () => {
  const kinds: FormatKind[] = [
    "bold",
    "italic",
    "strike",
    "code",
    "heading",
    "bullet",
    "numbered",
    "task",
    "quote",
  ];
  for (const text of ["가나 다라\r\n- 항목\r\n끝", "가나 다라\r- 항목\r끝", "가나 다라\n> 인용"]) {
    it(JSON.stringify(text), () => {
      for (const kind of kinds)
        for (const [a, b] of [
          [1, 1],
          [0, 5],
          [3, 8],
        ] as const) {
          const out = (st: EditorState) => {
            const s = st.update({ selection: EditorSelection.single(a, b) }).state;
            const edit = applyFormat(viewText(s), s.selection.main, kind);
            if (!edit) return docText(s);
            return docText(
              s.update({ changes: editToChanges(s, edit), userEvent: "input.format" }).state,
            );
          };
          expect(out(full(text)), `${kind} ${a}-${b}`).toBe(out(plain(text)));
        }
    });
  }
});

describe("E-6 typed punctuation that would become syntax is escaped", () => {
  // [text before, caret, typed, stored text after]
  const cases: [string, number, string, string][] = [
    ["", 0, "2 * 4 * 5", "2 * 4 * 5"], // never syntax: as typed
    ["", 0, "a*b*c", "a*b*c"], // a closing * completes a pair: shortcut
    ["", 0, "**굵게**", "**굵게**"],
    ["", 0, "~~취소~~", "~~취소~~"],
    ["", 0, "`code`", "`code`"], // a backslash cannot escape inside a code span: as typed
    ["x ", 2, "_y_", "x _y\\_"],
    ["*ab*", 2, "*", "*a\\*b*"], // alters an existing element
    ["**굵게**", 4, "*", "**굵게\\***"],
    ["", 0, "- 항목", "- 항목"], // line-start shortcuts
    ["", 0, "- [ ] 할 일", "- [ ] 할 일"],
    ["", 0, "1. 첫째", "1. 첫째"],
    ["", 0, "1) 첫째", "1) 첫째"],
    ["", 0, "## 제목", "## 제목"],
    ["", 0, "> 인용", "> 인용"],
    ["", 0, "> - 항목", "> - 항목"],
    ["", 0, "* 별", "* 별"],
    ["", 0, ">5 이상", "\\>5 이상"], // the next character shows the marker is not a shortcut
    ["", 0, ">-x", "\\>-x"], // markers typed together: the next character decides on the first one
    ["", 0, ">>x", "\\>>x"],
    ["", 0, ">- x", ">- x"],
    ["", 0, "## x", "## x"],
    ["", 0, "#태그", "#태그"], // never syntax
    ["", 0, "-5", "-5"],
    ["", 0, "1.5", "1.5"],
    ["", 0, "---", "--\\-"], // a rule is not a typed shortcut
    ["", 0, "***", "**\\*"],
    ["", 0, "```", "```"], // an opening code fence stays as typed (pending, see editor-fences.test.ts)
    ["``x```", 2, "`", "\\`\\`\\`x```"], // an escaped backtick escapes the run before it
    ["앞\n", 2, "==", "앞\n\\=="], // nor a setext underline
    ["앞\n", 2, "--", "앞\n\\--"],
    ["", 0, "[링크](https://e.com)", "[링크](https://e.com\\)"],
    ["", 0, "<b>", "<b\\>"],
    ["", 0, "[중요] 할 일", "[중요] 할 일"], // labels and note links are typed as is
    ["", 0, "[[01J|노트]]", "[[01J|노트]]"],
    ["", 0, "\\*", "\\*"], // escaped by the user
    ["", 0, "C:\\Users", "C:\\Users"],
    ["`ab`", 2, "*", "`a*b`"], // inside code nothing is syntax
    ["```\nx\n```", 4, "*_", "```\n*_x\n```"],
    ["한글", 1, "*", "한*글"],
  ];
  for (const [before, at, typed, want] of cases)
    it(`${JSON.stringify(before)} + ${JSON.stringify(typed)}`, () => {
      expect(docText(type(full(before, at), typed))).toBe(want);
      // The pure rule without a syntax tree (full parses) decides the same.
      let text = before;
      let pos = at;
      let pending: PendingMarker | null = null;
      for (const ch of typed) {
        const r = typedInsert(text, pos, pos, ch, pending);
        if (r) {
          for (const c of [...r.changes].reverse()) text = apply(text, c);
          pos = r.cursor;
        } else text = apply(text, { from: pos, to: pos++, insert: ch });
        pending = r?.pending ?? null;
      }
      expect(text).toBe(want);
    });

  it("keeps line endings: CRLF and lone-CR notes", () => {
    expect(docText(type(full("앞\r\n", 2), ">5"))).toBe("앞\r\n\\>5");
    expect(docText(type(full("앞\r", 2), "---"))).toBe("앞\r\\---"); // a setext underline
    expect(docText(type(full("앞\r\r", 3), "---"))).toBe("앞\r\r--\\-"); // a rule
    expect(docText(type(full("앞\r\n뒤", 1), "`"))).toBe("앞`\r\n뒤");
  });
  it("never touches the frontmatter", () => {
    expect(typedInsert("---\nid: x\n---\n", 5, 5, "*")).toBeNull();
  });
  it("one typed character is one change (one undo step with its escape)", () => {
    const st = type(full("*ab*", 2), "*");
    expect(docText(run(st, undo))).toBe("*ab*");
  });
  it("handles a keystroke in a 3000-line note (timing is checked only with POSTAPAD_PERF=1)", () => {
    let text = "";
    for (let i = 0; text.split("\n").length < 3000; i++)
      text += `## 제목 ${i}\n- [ ] **할 일** ~~취소~~ \`코드\` [링크](https://e.com)\n> 인용 a*b\n\n`;
    const st = full(text, text.length);
    // The results are the assertion; a wall-clock budget is a gate only when asked for (a busy machine is not a bug).
    const typed = typedSpec(st, text.length, text.length, "*");
    // A "*" on the empty last line is inserted as it is, with a pending marker; Backspace there is the usual key.
    expect(typed?.changes).toEqual([{ from: text.length, to: text.length, insert: "*" }]);
    expect(typed?.userEvent).toBe("input.type");
    expect(docText(type(st, "*")).endsWith("> 인용 a*b\n\n*")).toBe(true);
    expect(deleteKeySpec(st, false, FIELD)).toBeNull();
    if (process.env.POSTAPAD_PERF) {
      const t0 = performance.now();
      for (let i = 0; i < 5; i++) {
        typedSpec(st, text.length, text.length, "*");
        deleteKeySpec(st, false, FIELD);
      }
      expect((performance.now() - t0) / 5).toBeLessThan(150); // about 10 ms locally
    }
  });
  it("a selection typed over keeps the rule", () => {
    expect(docText(type(select(full("a b c"), 2, 3), "*"))).toBe("a * c");
  });
});

describe("E-6 a lone `-` typed under a paragraph (a list being started)", () => {
  /** Line classes and hidden text of the full view of `st`, as its field draws them. */
  const view = (st: EditorState) => {
    const specs = computeFullPreview(viewText(st), undefined, [], undefined, {
      typingDash: typingDash(st),
    });
    return {
      heading: specs.some((x) => x.type === "line" && /^cm-md-(?:h2|setext)$/.test(x.cls)),
      hidden: hiddenRanges(st, FIELD).map((r) => viewText(st).slice(r.from, r.to)),
    };
  };
  for (const [name, before] of [
    ["LF", "위 문단\n"],
    ["CRLF", "위 문단\r\n"],
    ["quote", "> 위 문단\n> "],
  ] as const) {
    it(`is not drawn as a setext heading while typed; Backspace removes one character (${name})`, () => {
      let st = type(full(before, documentFor(before).doc.length), "-");
      expect(docText(st)).toBe(before + "-"); // stored as typed
      expect(typingDash(st)).not.toBeNull();
      expect(view(st).heading).toBe(false);
      expect(view(st).hidden.join("")).not.toContain("-"); // the typed line is shown
      st = type(st, " ");
      expect(docText(st)).toBe(before + "- ");
      expect(view(st).heading).toBe(false);
      expect(view(st).hidden.join("")).not.toContain("-");
      st = backspace(st);
      expect(docText(st)).toBe(before + "-");
      expect(st.selection.main.head).toBe(st.doc.length);
      st = backspace(st);
      expect(docText(st)).toBe(before);
      expect(typingDash(st)).toBeNull();
    });
  }
  it("undo then redo of the typed `-` keeps it drawn as typed, not as a setext heading", () => {
    const before = "위 문단\n";
    let st = type(full(before, documentFor(before).doc.length), "-");
    const run = (s: EditorState, cmd: typeof undo): EditorState => {
      let out = s;
      cmd({ state: s, dispatch: (tr) => (out = tr.state) });
      return out;
    };
    st = run(st, undo);
    expect(docText(st)).toBe(before);
    st = run(st, redo);
    expect(docText(st)).toBe(before + "-");
    expect(typingDash(st)).not.toBeNull();
    expect(view(st).heading).toBe(false);
  });
  it("a list item typed on: no escape, no heading; `--` is still escaped", () => {
    const st = type(full("위\n", 2), "- 항목");
    expect(docText(st)).toBe("위\n- 항목");
    expect(typingDash(st)).toBeNull();
    expect(view(st).heading).toBe(false);
    expect(docText(type(full("위\n", 2), "--"))).toBe("위\n\\--");
  });
  it("left alone, the `-` keeps its Markdown meaning (a setext underline); the text is unchanged", () => {
    const st = select(type(full("위\n", 2), "- "), 0);
    expect(docText(st)).toBe("위\n- ");
    expect(typingDash(st)).toBeNull();
    expect(view(st).heading).toBe(true);
  });
  it("is never set by a paste, and an existing `-` line is not changed by a caret move", () => {
    const pasted = full("위\n", 2).update({
      changes: { from: 2, insert: "-" },
      selection: EditorSelection.cursor(3),
      userEvent: "input.paste",
    }).state;
    expect(typingDash(pasted)).toBeNull();
    expect(typingDash(select(full("위\n-\n아래", 0), 4))).toBeNull();
  });
  it("a composition is mapped only; the line is decided from the text afterwards", () => {
    const ctx: PreviewCtx = { composing: true };
    const st = full("위\n", 2, ctx).update({
      changes: { from: 2, insert: "-" },
      selection: EditorSelection.cursor(3),
      userEvent: "input.type.compose",
    }).state;
    expect(docText(st)).toBe("위\n-");
  });
});
