// Byte-exact document text for the editor (data-safety rule: text in === text out). DOM-free; uses only
// @codemirror/state, so it is unit-tested in Node.
//
// CodeMirror splits a document into lines and, by default, treats "\n", "\r\n" and "\r" all as line breaks and
// joins them back with "\n" - that would silently rewrite CRLF files. Instead the editor state is created with an
// explicit line separator: the FIRST line ending of the text (LF when there is none; the note format uses the same
// rule for lines it inserts). Only that separator splits lines; any other line-ending character stays an ordinary
// character inside its line (shown as a special-character marker), so mixed endings survive unchanged.
// state.sliceDoc() joins lines with the separator => the original string comes back exactly.
//
// Formatting commands (formatting.ts) work on the "\n" line view (`viewText`), whose offsets equal editor
// positions (a line break counts as one position). `editToChanges` turns their result into editor changes that
// leave every untouched line break as it was and use the separator for new ones.
import { EditorState, type ChangeSpec, type Extension } from "@codemirror/state";
import { minimalEdit, type FormatEdit } from "./formatting";

export type LineSeparator = "\n" | "\r\n" | "\r";

/** The first line ending in `text`, or "\n" when it has none. */
export function detectLineSeparator(text: string): LineSeparator {
  const i = text.search(/[\r\n]/);
  if (i < 0) return "\n";
  if (text.charAt(i) === "\n") return "\n";
  return text.charAt(i + 1) === "\n" ? "\r\n" : "\r";
}

/** The state extension that makes `text` round-trip exactly. */
export function lineSeparatorFor(text: string): Extension {
  return EditorState.lineSeparator.of(detectLineSeparator(text));
}

/** The document exactly as stored (lines joined with the state's separator). */
export function docText(state: EditorState): string {
  return state.sliceDoc();
}

/** Line view for the pure commands: lines joined with "\n"; offsets equal editor positions. */
export function viewText(state: EditorState): string {
  return state.doc.toString();
}

/** Turn "\n" in text produced by a command into the document's separator (new line breaks only). */
export function toDocBreaks(state: EditorState, s: string): string {
  return state.lineBreak === "\n" ? s : s.replace(/\n/g, state.lineBreak);
}

/** Normalize any line endings in inserted text (paste, drop, programmatic insert) to the document separator. */
export function normalizeInsert(state: EditorState, s: string): string {
  return s.replace(/\r\n|\r|\n/g, state.lineBreak);
}

/**
 * Editor changes for a command result computed on `viewText(state)`. The replaced region is compared line by
 * line: lines that are equal are skipped and, when the line count is unchanged, each line gets its own change,
 * so existing line breaks are never rewritten. Only genuinely new breaks are inserted (with the separator).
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
  if (e) out.push({ from: e.from, to: e.to, insert: toDocBreaks(state, e.insert) });
  return out;
}
