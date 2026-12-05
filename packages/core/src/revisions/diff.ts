// Line diff between two exact note texts (for the revision history view). Lines keep their line ending, so a change
// of only CRLF/LF or of the final newline shows up as a changed line: the diff never normalizes text.
// Myers' O(ND) algorithm on interned lines after trimming the common head and tail; when the texts differ in more
// than `maxEdits` lines the changed middle is reported as one removed block plus one added block (`coarse`).
// Pure TypeScript: no DOM, Node or Electron APIs.

export type DiffKind = "same" | "del" | "add";

/** One line of the diff: `text` is the exact line including its line ending (`\n`, `\r\n`, `\r` or none). */
export interface DiffLine {
  readonly kind: DiffKind;
  readonly text: string;
}

export interface LineDiff {
  readonly lines: readonly DiffLine[];
  readonly added: number;
  readonly removed: number;
  /** The texts differ too much for a line-by-line match: the changed middle is one removed and one added block. */
  readonly coarse: boolean;
}

/** Splits text into lines that keep their line ending. `""` has no lines. Joining the result gives `text` back. */
export function linesWithEndings(text: string): string[] {
  const out: string[] = [];
  let start = 0;
  for (let i = 0; i < text.length; i++) {
    const c = text.charCodeAt(i);
    if (c === 10 /* \n */) {
      out.push(text.slice(start, i + 1));
      start = i + 1;
    } else if (c === 13 /* \r */) {
      const end = text.charCodeAt(i + 1) === 10 ? i + 2 : i + 1;
      out.push(text.slice(start, end));
      start = end;
      i = end - 1;
    }
  }
  if (start < text.length) out.push(text.slice(start));
  return out;
}

/** The line ending of a line from `linesWithEndings`. */
export function lineEnding(line: string): "\n" | "\r\n" | "\r" | "" {
  if (line.endsWith("\r\n")) return "\r\n";
  if (line.endsWith("\n")) return "\n";
  if (line.endsWith("\r")) return "\r";
  return "";
}

export const DEFAULT_MAX_EDITS = 2000;

/** Line diff from `before` to `after`. */
export function diffLines(before: string, after: string, maxEdits = DEFAULT_MAX_EDITS): LineDiff {
  const a = linesWithEndings(before);
  const b = linesWithEndings(after);
  let head = 0;
  while (head < a.length && head < b.length && a[head] === b[head]) head++;
  let tail = 0;
  while (
    tail < a.length - head &&
    tail < b.length - head &&
    a[a.length - 1 - tail] === b[b.length - 1 - tail]
  )
    tail++;
  const midA = a.slice(head, a.length - tail);
  const midB = b.slice(head, b.length - tail);

  const lines: DiffLine[] = a.slice(0, head).map((text) => ({ kind: "same", text }));
  let middle = myers(midA, midB, maxEdits);
  const coarse = middle === null;
  if (middle === null) {
    middle = [
      ...midA.map((text): DiffLine => ({ kind: "del", text })),
      ...midB.map((text): DiffLine => ({ kind: "add", text })),
    ];
  }
  lines.push(...middle);
  for (const text of a.slice(a.length - tail)) lines.push({ kind: "same", text });
  let added = 0;
  let removed = 0;
  for (const l of lines) {
    if (l.kind === "add") added++;
    else if (l.kind === "del") removed++;
  }
  return { lines, added, removed, coarse };
}

/** Myers' shortest edit script; `null` when more than `maxD` lines differ. */
function myers(a: readonly string[], b: readonly string[], maxD: number): DiffLine[] | null {
  const n = a.length;
  const m = b.length;
  if (n === 0 && m === 0) return [];
  // Intern lines so the inner loop compares numbers.
  const ids = new Map<string, number>();
  const intern = (s: string): number => {
    let id = ids.get(s);
    if (id === undefined) {
      id = ids.size;
      ids.set(s, id);
    }
    return id;
  };
  const A = Int32Array.from(a, intern);
  const B = Int32Array.from(b, intern);
  const limit = Math.min(n + m, maxD);
  const off = limit + 1;
  const v = new Int32Array(2 * limit + 3);
  // trace[d] = v[k] for k in [-d, d] after step d.
  const trace: Int32Array[] = [];
  let found = -1;
  for (let d = 0; d <= limit && found < 0; d++) {
    for (let k = -d; k <= d; k += 2) {
      let x =
        k === -d || (k !== d && v[off + k - 1]! < v[off + k + 1]!)
          ? v[off + k + 1]!
          : v[off + k - 1]! + 1;
      let y = x - k;
      while (x < n && y < m && A[x] === B[y]) {
        x++;
        y++;
      }
      v[off + k] = x;
      if (x >= n && y >= m) found = d;
    }
    trace.push(v.slice(off - d, off + d + 1));
  }
  if (found < 0) return null;

  const out: DiffLine[] = [];
  let x = n;
  let y = m;
  for (let d = found; d > 0; d--) {
    const prev = trace[d - 1]!;
    const at = (k: number): number => prev[k + d - 1]!;
    const k = x - y;
    const prevK = k === -d || (k !== d && at(k - 1) < at(k + 1)) ? k + 1 : k - 1;
    const prevX = at(prevK);
    const prevY = prevX - prevK;
    while (x > prevX && y > prevY) {
      out.push({ kind: "same", text: a[--x]! });
      y--;
    }
    if (x === prevX) out.push({ kind: "add", text: b[--y]! });
    else out.push({ kind: "del", text: a[--x]! });
  }
  while (x > 0 && y > 0) {
    out.push({ kind: "same", text: a[--x]! });
    y--;
  }
  return out.reverse();
}

/** A run of diff lines to show, or a run of unchanged lines folded away. */
export type DiffBlock =
  | { readonly kind: "lines"; readonly start: number; readonly lines: readonly DiffLine[] }
  | { readonly kind: "fold"; readonly start: number; readonly count: number };

/**
 * Groups a diff for display: changed lines with `context` unchanged lines around them; longer unchanged runs are
 * folded. `start` is the index of the block's first line in `lines`.
 */
export function foldDiff(lines: readonly DiffLine[], context = 3): DiffBlock[] {
  const show = new Uint8Array(lines.length);
  for (let i = 0; i < lines.length; i++) {
    if (lines[i]!.kind === "same") continue;
    for (let j = Math.max(0, i - context); j <= Math.min(lines.length - 1, i + context); j++)
      show[j] = 1;
  }
  const out: DiffBlock[] = [];
  let i = 0;
  while (i < lines.length) {
    const start = i;
    const shown = show[i] === 1;
    while (i < lines.length && (show[i] === 1) === shown) i++;
    if (shown) out.push({ kind: "lines", start, lines: lines.slice(start, i) });
    else out.push({ kind: "fold", start, count: i - start });
  }
  return out;
}
