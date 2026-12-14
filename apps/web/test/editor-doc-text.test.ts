// Byte-exact editing (text in === text out): CRLF / CR / mixed documents, an LF frontmatter with a CRLF body (and
// the reverse), Korean text. Runs the same path the editor uses: EditorState (no DOM) + history + pure command +
// editToChanges.
import { EditorSelection, EditorState, Transaction, type TransactionSpec } from "@codemirror/state";
import { history, redo, undo } from "@codemirror/commands";
import { describe, expect, it } from "vitest";
import {
  docText,
  documentFor,
  editToChanges,
  lineEndings,
  replaceExact,
  splitText,
  toLineView,
  viewText,
} from "../src/editor/doc-text";
import { applyFormat, continueList, type FormatKind, type Sel } from "../src/editor/formatting";
import { indentEdit } from "../src/editor/indent";
import { lockFilter } from "../src/editor/prefix-lock";

const stateOf = (text: string, lock = 0) => {
  const { doc, extension } = documentFor(text);
  return EditorState.create({
    doc,
    extensions: [
      extension,
      history(),
      ...(lock > 0 ? [EditorState.transactionFilter.of((tr) => lockFilter(tr, lock))] : []),
    ],
  });
};

/** A mutable editor stand-in for the history commands. */
function editor(text: string, lock = 0) {
  const ed = {
    state: stateOf(text, lock),
    dispatch(tr: Parameters<Parameters<typeof undo>[0]["dispatch"]>[0]) {
      ed.state = tr.state;
    },
    apply(spec: TransactionSpec) {
      ed.state = ed.state.update(spec).state;
      return ed;
    },
    /** Type `insert` at `at` (or over [at, to)) the way CodeMirror does for keyboard input. */
    type(at: number, insert: string, to = at, userEvent = "input.type") {
      return ed.apply({
        changes: { from: at, to, insert },
        selection: EditorSelection.cursor(at + toLineView(insert).length),
        userEvent,
      });
    },
    get text() {
      return docText(ed.state);
    },
    undo: () => undo(ed),
    redo: () => redo(ed),
  };
  return ed;
}

/** Apply a command the way CmEditor.applyEdit does and return the stored text. */
function command(text: string, sel: Sel, kind: FormatKind | "enter" | "tab"): string {
  const st = stateOf(text);
  const view = viewText(st);
  const edit =
    kind === "enter"
      ? continueList(view, sel)
      : kind === "tab"
        ? indentEdit(view, sel, 2, false)
        : applyFormat(view, sel, kind);
  if (!edit) return docText(st);
  return docText(st.update({ changes: st.changes(editToChanges(st, edit)) }).state);
}

/** Editor position of `needle` (line breaks count as one position). */
const pos = (text: string, needle: string): number => {
  const i = toLineView(text).indexOf(needle);
  if (i < 0) throw new Error(`missing ${needle}`);
  return i;
};
/** Editor position right after `needle`. */
const after = (text: string, needle: string): number => pos(text, needle) + needle.length;

/** Lone CRs (a "\r" not followed by "\n"). */
const loneCr = (s: string): number => (s.match(/\r(?!\n)/g) ?? []).length;

const LF_FM = "---\nid: 01JFD3Q8ZK7W2N5V9XGMRT4B6C\npostapad: 1\n---\n";
const CRLF_FM = LF_FM.replace(/\n/g, "\r\n");

describe("splitting", () => {
  it("reads LF, CRLF and lone CR as line breaks and keeps their bytes", () => {
    expect(splitText("a\r\nb\nc\rd")).toEqual({
      lines: ["a", "b", "c", "d"],
      endings: ["\r\n", "\n", "\r"],
    });
    expect(splitText("")).toEqual({ lines: [""], endings: [] });
    expect(splitText("\r\r\n\n")).toEqual({
      lines: ["", "", "", ""],
      endings: ["\r", "\r\n", "\n"],
    });
    expect(toLineView("a\r\nb\rc\n")).toBe("a\nb\nc\n");
  });
  it("never keeps a carriage return inside a line", () => {
    const st = stateOf(LF_FM + "one\r\ntwo\r\n");
    expect(viewText(st)).not.toContain("\r");
    expect(st.doc.line(5).text).toBe("one");
    expect(lineEndings(st)).toEqual(["\n", "\n", "\n", "\n", "\r\n", "\r\n"]);
  });
});

describe("round trip without edits", () => {
  const samples = [
    "",
    "plain",
    "a\nb\n",
    "a\r\nb\r\n",
    "a\rb\r",
    "mixed\r\nline\nend\rings\r\n",
    "\r\n\r\n\n",
    "\r\r\n\n\r",
    "a\nb\r\nc\r\nd\re\nf\r\n\r\ng",
    "﻿# BOM 제목\r\n본문 ---\r\n---\r\n",
    "```\r\nunclosed fence\r\n",
    "NFD 한글: 한글\n",
    "tabs\tand  spaces  \n nbsp​zwsp",
    LF_FM + "본문\r\n둘째 줄\r\n",
    CRLF_FM + "body\nlines\n",
  ];
  it.each(samples)("state text === input (%j)", (text) => {
    expect(docText(stateOf(text))).toBe(text);
  });
});

describe("typing in an LF frontmatter + CRLF body", () => {
  const text = LF_FM + "first\r\nsecond\r\n";
  it("typing at the end of a line leaves no lone CR", () => {
    const ed = editor(text);
    ed.type(after(text, "first"), "X");
    expect(ed.text).toBe(LF_FM + "firstX\r\nsecond\r\n");
    expect(loneCr(ed.text)).toBe(0);
  });
  it("Enter inside the body inserts CRLF; the frontmatter keeps LF", () => {
    const ed = editor(text);
    ed.type(after(text, "first"), "\n");
    expect(ed.text).toBe(LF_FM + "first\r\n\r\nsecond\r\n");
    ed.type(pos(text, "first"), "\n"); // at the very start of the body
    expect(ed.text).toBe(LF_FM + "\r\nfirst\r\n\r\nsecond\r\n");
  });
  it("Enter on the last line (no break of its own) takes the ending of the line before", () => {
    const ed = editor(text);
    const end = ed.state.doc.length;
    ed.type(end, "z");
    ed.type(end + 1, "\n");
    ed.type(end + 2, "y");
    expect(ed.text).toBe(LF_FM + "first\r\nsecond\r\nz\r\ny");
  });
  it("pasted text with any line endings gets the region's", () => {
    const ed = editor(text);
    ed.type(after(text, "first"), "\nx\r\ny\rz\n", undefined, "input.paste");
    expect(ed.text).toBe(LF_FM + "first\r\nx\r\ny\r\nz\r\n\r\nsecond\r\n");
  });
  it("an empty body after an LF frontmatter gets LF", () => {
    const ed = editor(LF_FM);
    ed.type(ed.state.doc.length, "a\nb");
    expect(ed.text).toBe(LF_FM + "a\nb");
  });
});

describe("typing in a CRLF frontmatter + LF body (the reverse)", () => {
  const text = CRLF_FM + "first\nsecond\n";
  it("Enter, paste and list continuation in the body insert LF", () => {
    const ed = editor(text);
    ed.type(after(text, "first"), "\n");
    ed.type(ed.state.doc.length, "x\r\ny", undefined, "input.paste");
    expect(ed.text).toBe(CRLF_FM + "first\n\nsecond\nx\ny");
    const list = CRLF_FM + "- a\n- b\n";
    const p = after(list, "- a");
    expect(command(list, { from: p, to: p }, "enter")).toBe(CRLF_FM + "- a\n- \n- b\n");
  });
});

describe("mixed and lone-CR regions", () => {
  it("each region keeps its own ending", () => {
    const text = "lf\nlf\ncrlf\r\ncrlf\r\n";
    const ed = editor(text);
    ed.type(after(text, "crlf"), "\n");
    ed.type(after(text, "lf"), "\n");
    expect(ed.text).toBe("lf\n\nlf\ncrlf\r\n\r\ncrlf\r\n");
  });
  it("a new break in a lone-CR region is CRLF, never a lone CR", () => {
    const text = "a\rb\r";
    const ed = editor(text);
    ed.type(1, "\n");
    ed.type(ed.state.doc.length, "\n");
    expect(ed.text).toBe("a\r\n\rb\r\r\n");
    expect(loneCr(ed.text)).toBe(loneCr(text));
  });
  it("emptying the line between a lone CR and an LF never merges them; undo restores the LF", () => {
    // "a\r" + "" + "\nc" would read back as "a" CRLF "c": one line less than the editor shows.
    const ed = editor("a\rb\nc");
    ed.type(2, "", 3, "delete.backward");
    expect(ed.text).toBe("a\r\r\nc");
    expect(splitText(ed.text).lines).toEqual(ed.state.doc.toJSON());
    ed.undo();
    expect(ed.text).toBe("a\rb\nc");
  });
  it("a re-used lone CR never merges with a following LF", () => {
    // The CR after "a" and "b" are replaced by one break, which re-uses the CR.
    const ed = editor("a\rb\nc");
    ed.apply({ changes: { from: 1, to: 3, insert: "\n" } });
    expect(ed.text).toBe("a\r\r\nc");
    expect(splitText(ed.text).lines).toEqual(ed.state.doc.toJSON());
    ed.undo();
    expect(ed.text).toBe("a\rb\nc");
  });
  it("a new LF break never directly follows a lone CR", () => {
    const ed = editor("a\rx\rc");
    ed.apply({ changes: { from: 2, to: 3, insert: "\n" } }); // "x" -> an empty line and a new break
    expect(ed.text).toBe("a\r\r\n\rc");
    expect(splitText(ed.text).lines).toEqual(ed.state.doc.toJSON());
  });
});

describe("commands keep untouched bytes", () => {
  it("bold in a CRLF document changes only the delimiters", () => {
    const text = "제목\r\n오늘 회의 메모\r\n끝\r\n";
    const p = pos(text, "회의");
    expect(command(text, { from: p, to: p + 2 }, "bold")).toBe(
      "제목\r\n오늘 **회의** 메모\r\n끝\r\n",
    );
  });
  it("bullet over several CRLF lines keeps every CRLF", () => {
    const text = "a\r\nb\r\nc\r\n";
    const st = stateOf(text);
    expect(command(text, { from: 0, to: st.doc.length - 1 }, "bullet")).toBe(
      "- a\r\n- b\r\n- c\r\n",
    );
  });
  it("mixed endings stay exactly as they were", () => {
    const text = "a\r\nb\nc\rd";
    const st = stateOf(text);
    const out = command(text, { from: 0, to: st.doc.length }, "task");
    expect(out.replace(/- \[ \] /g, "")).toBe(text);
  });
  it("lone CR documents", () => {
    expect(command("x\ry", { from: 0, to: 0 }, "heading")).toBe("## x\ry");
  });
  it("Enter in a CRLF list inserts a CRLF line and renumbers", () => {
    const text = "1. 하나\r\n2. 둘\r\n";
    const p = after(text, "하나");
    expect(command(text, { from: p, to: p }, "enter")).toBe("1. 하나\r\n2. \r\n3. 둘\r\n");
  });
  it("Enter in a CRLF list under an LF frontmatter continues with CRLF", () => {
    const text = LF_FM + "- [ ] 우유\r\n- [ ] 계란\r\n";
    const p = after(text, "계란");
    expect(command(text, { from: p, to: p }, "enter")).toBe(
      LF_FM + "- [ ] 우유\r\n- [ ] 계란\r\n- [ ] \r\n",
    );
  });
  it("Enter on the last CRLF list line without a final newline", () => {
    const text = LF_FM + "- a\r\n- b";
    const p = after(text, "- b");
    expect(command(text, { from: p, to: p }, "enter")).toBe(LF_FM + "- a\r\n- b\r\n- ");
  });
  it("Tab on selected CRLF lines", () => {
    const text = "- a\r\n- b";
    const st = stateOf(text);
    expect(command(text, { from: 0, to: st.doc.length }, "tab")).toBe("  - a\r\n  - b");
  });
  it("check toggles one character in a CRLF document", () => {
    const text = "- [ ] 우유\r\n- [ ] 계란\r\n";
    const p = pos(text, "계란");
    expect(command(text, { from: p, to: p }, "check")).toBe("- [ ] 우유\r\n- [x] 계란\r\n");
  });
  it("line formats over CRLF lines under an LF frontmatter keep every CRLF and the frontmatter", () => {
    const text = LF_FM + "하나\r\n둘\r\n";
    const sel = { from: pos(text, "하나"), to: after(text, "둘") };
    expect(command(text, sel, "numbered")).toBe(LF_FM + "1. 하나\r\n2. 둘\r\n");
    expect(command(text, sel, "quote")).toBe(LF_FM + "> 하나\r\n> 둘\r\n");
    const bullets = LF_FM + "- 하나\r\n- 둘\r\n";
    const all = { from: pos(bullets, "- 하나"), to: after(bullets, "둘") };
    expect(command(bullets, all, "bullet")).toBe(LF_FM + "하나\r\n둘\r\n");
  });
});

describe("undo and redo", () => {
  it("restore the exact endings of removed line breaks", () => {
    const text = LF_FM + "a\r\nb\nc\rd\r\n";
    const ed = editor(text);
    const body = toLineView(LF_FM).length;
    ed.apply({ changes: { from: body, to: ed.state.doc.length }, userEvent: "delete" });
    expect(ed.text).toBe(LF_FM);
    ed.undo();
    expect(ed.text).toBe(text);
    ed.redo();
    expect(ed.text).toBe(LF_FM);
    ed.undo();
    expect(ed.text).toBe(text);
  });
  it("Backspace over several breaks in one history step comes back exactly", () => {
    const text = "x\r\ny\nz\r\n";
    const ed = editor(text);
    let at = ed.state.doc.length;
    while (at > 0) {
      ed.type(at - 1, "", at, "delete.backward");
      at--;
    }
    expect(ed.text).toBe("");
    ed.undo();
    expect(ed.text).toBe(text);
  });
  it("a typed break is redone with the same ending", () => {
    const text = LF_FM + "one\r\ntwo";
    const ed = editor(text);
    ed.type(after(text, "two"), "\n3");
    const typed = ed.text;
    expect(typed).toBe(LF_FM + "one\r\ntwo\r\n3");
    ed.undo();
    expect(ed.text).toBe(text);
    ed.redo();
    expect(ed.text).toBe(typed);
  });
});

describe("prefix", () => {
  it("replaceExact keeps the bytes of the new prefix; body breaks are untouched", () => {
    const text = LF_FM + "a\r\nb\r\n";
    const ed = editor(text);
    const lock = toLineView(LF_FM).length;
    const next = CRLF_FM.replace("postapad: 1", "pinned: true\r\npostapad: 1");
    ed.apply(replaceExact(0, lock, next));
    expect(ed.text).toBe(next + "a\r\nb\r\n");
  });
  it("select all + type under the lock replaces only the body; new lines take the body's ending", () => {
    const text = LF_FM + "old\r\nbody\r\n";
    const ed = editor(text, toLineView(LF_FM).length);
    ed.type(0, "new\nbody\n", ed.state.doc.length);
    expect(ed.text).toBe(LF_FM + "new\r\nbody\r\n");
  });
});

describe("fuzz", () => {
  // Deterministic PRNG (mulberry32) so a failure is reproducible from its seed.
  const rng = (seed: number) => () => {
    seed = (seed + 0x6d2b79f5) | 0;
    let t = Math.imul(seed ^ (seed >>> 15), 1 | seed);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
  const pick = <T>(r: () => number, xs: readonly T[]): T => xs[Math.floor(r() * xs.length)]!;
  const EVENTS = ["input.type", "delete.backward", "input.paste", "input.format", undefined];

  /**
   * Random edits (typing, deleting, pasting text with any line endings) on a random document. Optionally the
   * prefix is replaced now and then outside the history, as a metadata change does. Checks after every step that
   * the stored text has exactly the lines the editor shows and no new lone CR; then that undo walks back through
   * earlier states to the start (with the current prefix) and redo walks forward to the end.
   */
  function run(seed: number, breaks: readonly string[], withPrefix: boolean) {
    const r = rng(seed);
    const piece = (max = 6) => {
      let s = "";
      const n = Math.floor(r() * max);
      for (let i = 0; i < n; i++)
        s += r() < 0.35 ? pick(r, breaks) : pick(r, ["a", "한", " ", "-"]);
      return s;
    };
    const prefixOf = () =>
      `---${pick(r, breaks)}k: ${piece(3).replace(/[\r\n]/g, "")}${pick(r, breaks)}---${pick(r, ["\n", "\r\n"])}`;
    let prefix = withPrefix ? prefixOf() : "";
    const startBody = piece() + piece() + piece();
    const ed = editor(prefix + startBody);
    const lones = loneCr(prefix + startBody) + 2 * (withPrefix ? 20 : 0);
    const bodies = [startBody];
    for (let step = 0; step < 30; step++) {
      if (withPrefix && r() < 0.15) {
        const next = prefixOf();
        ed.apply({
          ...replaceExact(0, toLineView(prefix).length, next),
          annotations: Transaction.addToHistory.of(false),
        });
        prefix = next;
      } else {
        const lock = toLineView(prefix).length;
        const len = ed.state.doc.length;
        const from = lock + Math.floor(r() * (len - lock + 1));
        const to = Math.min(len, from + Math.floor(r() * 4));
        const insert = piece().replace(/\r/g, r() < 0.5 ? "" : "\r");
        ed.apply({ changes: { from, to, insert }, userEvent: pick(r, EVENTS) });
      }
      const text = ed.text;
      const where = `seed ${seed}, step ${step}`;
      expect(text.startsWith(prefix), where).toBe(true);
      expect(toLineView(text), where).toBe(viewText(ed.state)); // stored lines === shown lines
      expect(loneCr(text), where).toBeLessThanOrEqual(lones); // never a new lone CR
      bodies.push(text.slice(prefix.length));
    }
    // Undo: every state is an earlier one (events may have been joined), ending at the start.
    let at = bodies.length - 1;
    while (ed.undo()) {
      const body = ed.text.slice(prefix.length);
      expect(ed.text.startsWith(prefix), `seed ${seed}`).toBe(true);
      const k = bodies.lastIndexOf(body, at - 1);
      expect(k, `seed ${seed}: undo gave a state that never existed`).toBeGreaterThanOrEqual(0);
      at = k;
    }
    expect(ed.text, `seed ${seed}`).toBe(prefix + startBody);
    // Redo: forward through the same states to the end.
    while (ed.redo()) {
      const k = bodies.indexOf(ed.text.slice(prefix.length), at + 1);
      expect(k, `seed ${seed}: redo gave a state that never existed`).toBeGreaterThanOrEqual(0);
      at = k;
    }
    expect(ed.text, `seed ${seed}`).toBe(prefix + bodies[bodies.length - 1]!);
  }

  // 400 seeds per group, run as chunks of 50 so no single test is long: the work is pure CPU, and one big loop ran
  // past the test timeout on a machine busy with other suites.
  const CHUNK = 50;
  const chunks = (from: number) => Array.from({ length: 400 / CHUNK }, (_, i) => from + i * CHUNK);
  const seedsOf = (start: number) => Array.from({ length: CHUNK }, (_, i) => start + i);
  describe.each(chunks(1))("LF / CRLF documents from seed %i", (start) => {
    it("keeps text, lines and history", () => {
      for (const s of seedsOf(start)) run(s, ["\n", "\r\n"], false);
    });
  });
  describe.each(chunks(1001))("documents with lone CRs from seed %i", (start) => {
    it("keeps text, lines and history", () => {
      for (const s of seedsOf(start)) run(s, ["\n", "\r\n", "\r"], false);
    });
  });
  describe.each(chunks(2001))("prefix replaced outside the history, from seed %i", (start) => {
    it("keeps text, lines and history", () => {
      for (const s of seedsOf(start)) run(s, ["\n", "\r\n"], true);
      for (const s of seedsOf(start + 1000)) run(s, ["\n", "\r\n", "\r"], true);
    });
  });

  /**
   * Several changes in one transaction (multiple cursors, input joined into one history event): every line break
   * that no change removed keeps its bytes (or its LF becomes CRLF by the merge guard), and undoing everything
   * gives back the start bytes.
   */
  it.each(chunks(4001))(
    "multi-change transactions keep the bytes of every untouched break, from seed %i",
    (start) => {
      for (const seed of seedsOf(start)) {
        const r = rng(seed);
        const piece = (max: number) => {
          let s = "";
          const n = Math.floor(r() * max);
          for (let i = 0; i < n; i++)
            s += r() < 0.4 ? pick(r, ["\n", "\r\n", "\r"]) : pick(r, ["a", "한", ""]);
          return s;
        };
        const start = piece(12) + piece(12);
        const ed = editor(start);
        for (let step = 0; step < 20; step++) {
          const before = ed.state;
          const len = before.doc.length;
          const changes = [];
          for (let at = 0, n = 1 + Math.floor(r() * 3); n > 0 && at <= len; n--) {
            const from = at + Math.floor(r() * (len - at + 1));
            const to = Math.min(len, from + Math.floor(r() * 4));
            changes.push({ from, to, insert: piece(4) });
            at = to + 1;
          }
          const tr = before.update({
            changes,
            userEvent: pick(r, ["input.type", "delete.backward", "input.type.compose"]),
          });
          const where = `seed ${seed}, step ${step}`;
          const old = lineEndings(before);
          const now = lineEndings(tr.state);
          expect(now.length, where).toBe(tr.state.doc.lines - 1);
          expect(toLineView(docText(tr.state)), where).toBe(viewText(tr.state));
          const removed: [number, number][] = [];
          tr.changes.iterChanges((a, b) => removed.push([a, b]));
          old.forEach((e, i) => {
            const p = before.doc.line(i + 1).to;
            if (removed.some(([a, b]) => a <= p && p < b)) return;
            const line = tr.state.doc.lineAt(tr.changes.mapPos(p, 1));
            const got = now[line.number - 1];
            const guarded =
              e === "\n" && got === "\r\n" && line.length === 0 && now[line.number - 2] === "\r";
            expect(got === e || guarded, `${where}, break ${i}`).toBe(true);
          });
          ed.state = tr.state;
        }
        while (ed.undo());
        expect(ed.text, `seed ${seed}`).toBe(start);
      }
    },
  );
});
