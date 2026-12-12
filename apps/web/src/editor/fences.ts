// Code fences (CommonMark fenced code blocks) on the editor's line view ("\n" between lines, doc-text.ts): which
// line opens a fence, where each block ends, and the Enter command that closes a fence the user is opening
// (docs/FORMAT.md §2.4 E-5). Pure and DOM-free, shared by every mode.
//
// Recognized like formatting.ts' fenceMask: a run of 3 or more backticks or tildes after at most 3 spaces, inside
// any number of quote markers; a fence inside a quote ends where the quote does. A backtick fence's info string has
// no backtick (CommonMark), so "```a`" is not a fence.

/** Quote markers, then up to 3 spaces, then the run, then the info string. */
const FENCE_LINE = /^((?: {0,3}>[ \t]?)*)( {0,3})(`{3,}|~{3,})(.*)$/;
const QUOTE_PREFIX = /^ {0,3}(?:>[ \t]?)+/;

export interface FenceOpen {
  /** Offset of the run in the line (after indentation and quote markers). */
  runAt: number;
  /** The quote markers before the run ("" outside a quote). */
  quote: string;
  /** Quote depth (number of `>`). */
  depth: number;
  ch: "`" | "~";
  len: number;
  info: string;
}

/** The fence a line would open, or null. Says nothing about whether the line is inside a code block. */
export function fenceOpenOf(line: string): FenceOpen | null {
  const m = FENCE_LINE.exec(line);
  if (!m) return null;
  const quote = m[1] ?? "";
  const run = m[3] ?? "";
  const info = m[4] ?? "";
  const ch = run.charAt(0) as "`" | "~";
  if (ch === "`" && info.includes("`")) return null;
  return {
    runAt: quote.length + (m[2] ?? "").length,
    quote,
    depth: (quote.match(/>/g) ?? []).length,
    ch,
    len: run.length,
    info,
  };
}

function unquote(line: string): { depth: number; rest: string } {
  const m = QUOTE_PREFIX.exec(line);
  if (!m) return { depth: 0, rest: line };
  return { depth: (m[0].match(/>/g) ?? []).length, rest: line.slice(m[0].length) };
}

/** A fenced code block: line indices of its opening and closing fence (null: no closing fence). */
export interface FenceBlock {
  open: number;
  close: number | null;
  fence: FenceOpen;
}

/** The fenced code blocks of `lines`, in order. A block that a quote's end cuts off has no closing fence. */
export function fenceBlocks(lines: readonly string[]): FenceBlock[] {
  const out: FenceBlock[] = [];
  let cur: FenceBlock | null = null;
  lines.forEach((l, i) => {
    if (cur) {
      const q = unquote(l);
      if (q.depth < cur.fence.depth) cur = null;
      else {
        const m = /^ {0,3}(`{3,}|~{3,})[ \t]*$/.exec(q.rest);
        const run = m?.[1] ?? "";
        if (run.startsWith(cur.fence.ch) && run.length >= cur.fence.len) {
          cur.close = i;
          cur = null;
        }
        return;
      }
    }
    const f = fenceOpenOf(l);
    if (f) {
      cur = { open: i, close: null, fence: f };
      out.push(cur);
    }
  });
  return out;
}

/** The block whose opening fence is line `l` (not a closing fence or a line inside another block), or null. */
export function fenceBlockAt(lines: readonly string[], l: number): FenceBlock | null {
  return fenceBlocks(lines).find((b) => b.open === l) ?? null;
}

export interface FenceCloseEdit {
  from: number;
  to: number;
  insert: string;
  selFrom: number;
  selTo: number;
}

/**
 * E-5, Enter at the end of a line that opens a fence with no closing fence: a line break, an empty line for the
 * code and the closing fence (the same run, with the opening line's indentation and quote markers), caret on the
 * empty line. Inside a quote the empty line keeps the quote markers, so the block stays in the quote. Null when
 * Enter should do its usual thing (not an opening fence, the fence is already closed, caret not at the end of the
 * line, a selection).
 */
export function fenceCloseEdit(
  text: string,
  sel: { from: number; to: number },
): FenceCloseEdit | null {
  if (sel.from !== sel.to) return null;
  const pos = sel.from;
  const lineStart = text.lastIndexOf("\n", pos - 1) + 1;
  const nl = text.indexOf("\n", pos);
  if (nl >= 0 ? nl !== pos : pos !== text.length) return null; // caret not at the end of its line
  const line = text.slice(lineStart, pos);
  const f = fenceOpenOf(line);
  if (!f) return null;
  const head = text.slice(0, pos).split("\n");
  const rest = text.slice(pos).split("\n");
  const lines = [
    ...head.slice(0, -1),
    (head[head.length - 1] ?? "") + (rest[0] ?? ""),
    ...rest.slice(1),
  ];
  const block = fenceBlockAt(lines, head.length - 1);
  if (block?.close !== null) return null;
  const middle = f.quote.length > 0 && !/[ \t]$/.test(f.quote) ? f.quote + " " : f.quote;
  const insert = "\n" + middle + "\n" + line.slice(0, f.runAt) + f.ch.repeat(f.len);
  const caret = pos + 1 + middle.length;
  return { from: pos, to: pos, insert, selFrom: caret, selTo: caret };
}
