// Byte-exact document text for the editor (data-safety rule: text in === text out). DOM-free; unit-tested in Node.
//
// The editor document is plain lines: CodeMirror splits text on LF, CRLF and lone CR (the line endings of the note
// format) and never keeps a "\r" inside a line. The bytes of every line break live beside the document in a state
// field (`list[i]` = the ending of line i + 1), so a note with an LF frontmatter and a CRLF body (or any other mix)
// shows proper lines and comes back exactly: docText() joins the lines with their own endings.
//
// The field follows every change:
// - A break that a change removes and re-inserts at the same place (a command rewriting several lines, a paste over
//   a selection) keeps its old ending, in order.
// - Any other new break (Enter, list continuation, paste, drop, IME) takes the ending of the break that ends the
//   line it is typed in, or the one before it on the last line: a CRLF region gets CRLF, an LF region gets LF.
//   A new break is never a lone CR (a lone-CR region gets CRLF).
// - An edit that leaves an empty line between a lone CR and an LF (the "\r" + "\n" would read back as one CRLF)
//   turns that LF into CRLF, so the stored text always has the lines the editor shows.
// - Undo and redo restore the exact endings of the breaks they bring back (history effects).
//
// Formatting commands (formatting.ts) work on the "\n" line view (`viewText`), whose offsets equal editor
// positions (a line break counts as one position). `editToChanges` turns their result into editor changes that
// leave every untouched line as it was.
import { invertedEffects } from "@codemirror/commands";
import {
  EditorState,
  MapMode,
  StateEffect,
  StateField,
  Text,
  type ChangeSpec,
  type Extension,
  type Transaction,
} from "@codemirror/state";
import { minimalEdit, type FormatEdit } from "./formatting";

export type LineEnding = "\n" | "\r\n" | "\r";

/** The line endings of a document: `list[i]` ends line i + 1. */
interface Endings {
  readonly list: readonly LineEnding[];
  /** Endings that are not LF. */
  readonly foreign: number;
  /** Lone CRs. */
  readonly cr: number;
}

const LINE_BREAK = /(\r\n|\r|\n)/;

function endingsOf(list: readonly LineEnding[]): Endings {
  let foreign = 0;
  let cr = 0;
  for (const e of list) {
    if (e !== "\n") foreign++;
    if (e === "\r") cr++;
  }
  return { list, foreign, cr };
}

/** `text` as lines plus the ending of every line break (LF, CRLF and lone CR, as the note format reads them). */
export function splitText(text: string): { lines: string[]; endings: LineEnding[] } {
  const parts = text.split(LINE_BREAK);
  const lines: string[] = [];
  const endings: LineEnding[] = [];
  parts.forEach((p, i) => (i % 2 === 0 ? lines.push(p) : endings.push(p as LineEnding)));
  return { lines, endings };
}

/**
 * Legacy: a state that splits lines on the FIRST line ending of `text` only (other endings stay inside lines).
 * Kept for the full-WYSIWYG prototype's tests; the editor uses documentFor().
 */
export function lineSeparatorFor(text: string): Extension {
  const i = text.search(/[\r\n]/);
  const sep = i < 0 || text.charAt(i) === "\n" ? "\n" : text.charAt(i + 1) === "\n" ? "\r\n" : "\r";
  return EditorState.lineSeparator.of(sep);
}

/** `text` as the editor shows it: every line break as one "\n". */
export function toLineView(text: string): string {
  return text.replace(/\r\n?/g, "\n");
}

/**
 * Exact endings for line breaks, each addressed by its position (the line end before it) in the document after
 * the transaction. Used by undo/redo and by replacements whose bytes are known (replaceExact). A break that a
 * mapped change deletes is dropped: joined history events must never shift an ending onto another break.
 *
 * In a history entry the positions are in the document the undo produces (that is how the history maps the
 * effects of joined events). The history also maps them through changes made outside it, which it expresses in
 * the current document; the editor makes only one such change, the prefix replacement, and it lies before every
 * body position, so a position past that mapping's length simply moves by the length difference.
 */
interface Restore {
  readonly pos: readonly number[];
  readonly endings: readonly LineEnding[];
}
const restoreEndings = StateEffect.define<Restore>({
  map: (v, mapping) => {
    const pos: number[] = [];
    const endings: LineEnding[] = [];
    v.pos.forEach((p, i) => {
      const m =
        p > mapping.length
          ? p + mapping.newLength - mapping.length
          : mapping.mapPos(p, 1, MapMode.TrackAfter);
      if (m !== null) {
        pos.push(m);
        endings.push(v.endings[i]!);
      }
    });
    return pos.length ? { pos, endings } : undefined;
  },
});

/** Breaks that existed before a transaction and that its merge guard changed, for its history entry. */
const guarded = new WeakMap<Transaction, Restore>();

/** The ending for a new line break typed into the line(s) ending with old break `last`. */
function regionEnding(old: readonly LineEnding[], last: number): LineEnding {
  const e = old[last] ?? old[last - 1] ?? "\n";
  return e === "\r" ? "\r\n" : e;
}

/** The breaks after a change: old ones copied, new ones from re-use or the region; null when no break changed. */
function mapBreaks(
  old: readonly LineEnding[],
  tr: Transaction,
): { list: LineEnding[]; added: Set<number> } | null {
  const oldDoc = tr.startState.doc;
  let list = null as LineEnding[] | null; // (assigned in the callback)
  const added = new Set<number>();
  let next = 0;
  tr.changes.iterChanges((fromA, toA, _fromB, _toB, inserted) => {
    const first = oldDoc.lineAt(fromA).number - 1; // first old break inside [fromA, toA]
    const last = oldDoc.lineAt(toA).number - 1; // end (exclusive) of the old breaks inside it
    const count = inserted.lines - 1;
    if (first === last && count === 0) return; // no line break removed or added
    list ??= [];
    for (; next < first; next++) list.push(old[next]!);
    const region = regionEnding(old, last);
    for (let k = 0; k < count; k++) {
      added.add(list.length);
      list.push(first + k < last ? old[first + k]! : region);
    }
    next = last;
  });
  if (!list) return null;
  for (; next < old.length; next++) list.push(old[next]!);
  return { list, added };
}

/** Applies exact endings (undo/redo, replaceExact) to `list` in place. */
function restore(list: LineEnding[], doc: Text, v: Restore): void {
  v.pos.forEach((p, i) => {
    if (p < 0 || p > doc.length) return;
    const line = doc.lineAt(p);
    if (line.to === p && line.number - 1 < list.length) list[line.number - 1] = v.endings[i]!;
  });
}

/**
 * Merge guard: a lone CR, an empty line and an LF ("\r" + "" + "\n") read back as ONE line break, so the stored
 * text would lose a line the editor shows. When an edit leaves an empty line between the two, the LF becomes CRLF
 * (CRLF never merges with a neighbour). Only lines the edit touched can be affected. Runs on the final endings
 * of the transaction (after undo/redo restored theirs), so it never reacts to an intermediate state.
 */
function guard(value: Endings, added: ReadonlySet<number>, tr: Transaction): Endings {
  const doc = tr.state.doc;
  let list = null as LineEnding[] | null; // (assigned in the callback)
  const undoPos: number[] = [];
  tr.changes.iterChangedRanges((_fromA, _toA, fromB, toB) => {
    const cur = list ?? value.list;
    const to = doc.lineAt(toB).number;
    for (let n = Math.max(2, doc.lineAt(fromB).number); n <= to && n <= cur.length; n++) {
      if (cur[n - 2] !== "\r" || cur[n - 1] !== "\n" || doc.line(n).length !== 0) continue;
      list ??= value.list.slice();
      list[n - 1] = "\r\n";
      // A break that existed before the edit gets its LF back on undo (an added one is removed by the undo).
      if (!added.has(n - 1)) undoPos.push(tr.changes.invertedDesc.mapPos(doc.line(n).to, 1));
    }
  });
  if (undoPos.length) guarded.set(tr, { pos: undoPos, endings: undoPos.map(() => "\n") });
  return list ? endingsOf(list) : value;
}

/** Positions (line ends) and endings of the breaks `first` .. `last - 1` of `doc`. */
function breaksOf(doc: Text, list: readonly LineEnding[], first: number, last: number): Restore {
  const pos: number[] = [];
  for (let i = first; i < last; i++) pos.push(doc.line(i + 1).to);
  return { pos, endings: list.slice(first, last) };
}

const NO_BREAKS: ReadonlySet<number> = new Set();

const endingsField = StateField.define<Endings>({
  create: (state) => endingsOf(new Array<LineEnding>(state.doc.lines - 1).fill("\n")),
  update(value, tr) {
    const restores = tr.effects.filter((e) => e.is(restoreEndings));
    if (!tr.docChanged && restores.length === 0) return value;
    const mapped = tr.docChanged ? mapBreaks(value.list, tr) : null;
    let next = value;
    if (mapped || restores.length) {
      const list = mapped ? mapped.list : value.list.slice();
      for (const e of restores) restore(list, tr.state.doc, e.value as Restore);
      next = endingsOf(list);
    }
    return tr.docChanged && next.cr > 0 ? guard(next, mapped?.added ?? NO_BREAKS, tr) : next;
  },
});

/** History: the endings of the breaks a change removes or guards come back exactly on undo (and redo). */
const invertEndings = invertedEffects.of((tr) => {
  const value = tr.startState.field(endingsField, false);
  if (!tr.docChanged || !value) return [];
  tr.state.field(endingsField, false); // computes this transaction's guard entries
  const doc = tr.startState.doc;
  const out: StateEffect<unknown>[] = [];
  tr.changes.iterChanges((fromA, toA) => {
    const first = doc.lineAt(fromA).number - 1;
    const last = doc.lineAt(toA).number - 1;
    if (last > first) out.push(restoreEndings.of(breaksOf(doc, value.list, first, last)));
  });
  const g = guarded.get(tr);
  if (g) out.push(restoreEndings.of(g));
  return out;
});

/** The document and the state extension for `text`: docText() of the new state is `text` exactly. */
export function documentFor(text: string): { doc: Text; extension: Extension } {
  const { lines, endings } = splitText(text);
  return {
    doc: Text.of(lines),
    extension: [endingsField.init(() => endingsOf(endings)), invertEndings],
  };
}

/** Transaction parts replacing [from, to) by `text` with its own exact line endings (not the region's). */
export function replaceExact(
  from: number,
  to: number,
  text: string,
): { changes: ChangeSpec; effects: StateEffect<unknown> } {
  const { lines, endings } = splitText(text);
  const pos: number[] = [];
  let at = from;
  for (let i = 0; i < endings.length; i++) pos.push((at += lines[i]!.length) + i);
  return {
    changes: { from, to, insert: Text.of(lines) },
    effects: restoreEndings.of({ pos, endings }),
  };
}

/** The ending of every line break (index i ends line i + 1). */
export function lineEndings(state: EditorState): readonly LineEnding[] {
  return state.field(endingsField, false)?.list ?? [];
}

/**
 * The document exactly as stored: lines joined with their own endings. Runs on every change (the editor's change
 * callback), so each run of equal endings is sliced in one piece: a CRLF note or an LF frontmatter over a CRLF
 * body costs about as much as doc.toString(), not one string per line.
 */
export function docText(state: EditorState): string {
  const e = state.field(endingsField, false);
  const doc = state.doc;
  if (!e || e.foreign === 0) return doc.toString();
  const list = e.list;
  let out = "";
  let start = 0; // first break of the current run of equal endings
  for (let i = 1; i <= list.length; i++) {
    if (i < list.length && list[i] === list[start]) continue;
    // Breaks start .. i - 1 are equal: lines start + 1 .. i, each followed by that ending.
    const sep = list[start]!;
    out += doc.sliceString(doc.line(start + 1).from, doc.line(i).to, sep) + sep;
    start = i;
  }
  return out + doc.line(doc.lines).text;
}

/** Line view for the pure commands: lines joined with "\n"; offsets equal editor positions. */
export function viewText(state: EditorState): string {
  return state.doc.toString();
}

/**
 * Editor changes for a command result computed on `viewText(state)`. The replaced region is compared line by
 * line: lines that are equal are skipped and, when the line count is unchanged, each line gets its own change,
 * so existing line breaks are never touched. New breaks get their ending from the endings field.
 */
export function editToChanges(state: EditorState, edit: FormatEdit): ChangeSpec[] {
  const len = state.doc.length;
  const from = Math.max(0, Math.min(edit.from, len));
  const to = Math.max(from, Math.min(edit.to, len));
  const before = state.doc.sliceString(from, to, "\n");
  const bl = before.split("\n");
  const al = edit.insert.split("\n");
  // Common leading / trailing whole lines (the first and last pieces are partial lines; that is fine: equal
  // pieces at the same position stay equal).
  let head = 0;
  while (head < bl.length - 1 && head < al.length - 1 && bl[head] === al[head]) head++;
  let tail = 0;
  while (
    tail < bl.length - 1 - head &&
    tail < al.length - 1 - head &&
    bl[bl.length - 1 - tail] === al[al.length - 1 - tail]
  )
    tail++;
  const bMid = bl.slice(head, bl.length - tail);
  const aMid = al.slice(head, al.length - tail);
  let pos = from;
  for (let i = 0; i < head; i++) pos += (bl[i] ?? "").length + 1;

  const out: ChangeSpec[] = [];
  if (bMid.length === aMid.length) {
    bMid.forEach((b, i) => {
      const e = minimalEdit(pos, b, aMid[i] ?? "", 0, 0);
      if (e) out.push({ from: e.from, to: e.to, insert: e.insert });
      pos += b.length + 1;
    });
    return out;
  }
  const midBefore = bMid.join("\n");
  const e = minimalEdit(pos, midBefore, aMid.join("\n"), 0, 0);
  if (e) out.push({ from: e.from, to: e.to, insert: e.insert });
  return out;
}
