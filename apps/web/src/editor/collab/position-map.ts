// Positions and changes between the editor and the live note body (docs/SYNC.md section 11). DOM-free and free of
// the CRDT library, so it is unit-tested in Node on EditorState alone.
//
// The editor keeps line breaks out of its lines (doc-text.ts): a break is one position whatever its bytes, and its
// exact ending (LF, CRLF or lone CR) lives in a state field. The live body is the stored text itself, so a CRLF is
// two units there. An editor position maps to a stored offset by adding the CRLF breaks before its line.
//
// Two rules keep every replica byte-exact:
// - A change sent to the body never starts or ends between CR and LF, nor inside a surrogate pair (`diffBounds`).
// - A remote change is applied to the editor through whole lines that start a line both before and after the
//   change, with the exact ending of every break in them (`remoteChanges`). So the editor text stays equal to the
//   body even when concurrent edits put an insert between a CR and an LF, or after a lone CR.
import {
  Transaction,
  type ChangeSpec,
  type EditorState,
  type StateEffect,
  type Text,
} from "@codemirror/state";
import { lineEndings, replaceExact, toLineView, type LineEnding } from "../doc-text";
import { prefixReplace } from "../prefix-lock";

/** One change of the body text: [from, to) in the body before the change replaced by `insert`. */
export interface BodyOp {
  readonly from: number;
  readonly to: number;
  readonly insert: string;
}

/**
 * Number of CRLF breaks before each line (`sums[k]` = CRLFs among breaks 0 .. k - 1), or null when there is none.
 * Cached per endings list: the editor makes a new list only when a break was added, removed or changed, so typing
 * inside a line never recounts.
 */
const sumsCache = new WeakMap<readonly LineEnding[], Int32Array | null>();

function crlfSums(list: readonly LineEnding[]): Int32Array | null {
  const hit = sumsCache.get(list);
  if (hit !== undefined) return hit;
  let sums: Int32Array | null = null;
  if (list.includes("\r\n")) {
    sums = new Int32Array(list.length + 1);
    let n = 0;
    for (let i = 0; i < list.length; i++) {
      sums[i] = n;
      if (list[i] === "\r\n") n++;
    }
    sums[list.length] = n;
  }
  sumsCache.set(list, sums);
  return sums;
}

/** Editor positions ↔ stored offsets (UTF-16 units of the exact text) for one editor state. */
export class PositionMap {
  private readonly doc: Text;
  private readonly list: readonly LineEnding[];
  private readonly sums: Int32Array | null;

  constructor(state: EditorState) {
    this.doc = state.doc;
    this.list = lineEndings(state);
    this.sums = crlfSums(this.list);
  }

  /** Extra stored units before line `n` (1-based): one per CRLF break before it. */
  private extra(n: number): number {
    return this.sums ? this.sums[n - 1]! : 0;
  }

  /** Stored offset of an editor position. */
  stored(pos: number): number {
    return this.sums ? pos + this.extra(this.doc.lineAt(pos).number) : pos;
  }

  /** Stored length of the whole document. */
  get storedLength(): number {
    return this.doc.length + (this.sums ? this.sums[this.list.length]! : 0);
  }

  /**
   * Editor position of a stored offset. An offset inside a two-unit break (between its CR and LF) gives the end of
   * the line that break ends.
   */
  pos(offset: number): number {
    const doc = this.doc;
    const off = Math.max(0, Math.min(offset, this.storedLength));
    if (!this.sums) return off;
    let lo = 1;
    let hi = doc.lines;
    while (lo < hi) {
      const mid = (lo + hi + 1) >> 1;
      if (doc.line(mid).from + this.extra(mid) <= off) lo = mid;
      else hi = mid - 1;
    }
    const line = doc.line(lo);
    return line.from + Math.min(off - (line.from + this.extra(lo)), line.length);
  }

  /** The ending of the break after line `n` ("" for the last line). */
  ending(n: number): string {
    return n < this.doc.lines ? (this.list[n - 1] ?? "\n") : "";
  }

  /**
   * Exact stored text of the editor range [from, to). A range that reaches the start of the next line includes the
   * break before it with its own ending.
   */
  slice(from: number, to: number): string {
    const doc = this.doc;
    if (to <= from) return "";
    let out = "";
    const last = doc.lineAt(to).number;
    for (let n = doc.lineAt(from).number; n <= last; n++) {
      const line = doc.line(n);
      const a = Math.max(from, line.from);
      const b = Math.min(to, line.to);
      if (b > a) out += line.text.slice(a - line.from, b - line.from);
      if (to > line.to) out += this.ending(n);
    }
    return out;
  }

  /** The stored code unit at `offset` ("" past the end). */
  charAt(offset: number): string {
    if (offset < 0 || offset >= this.storedLength) return "";
    const p = this.pos(offset);
    const line = this.doc.lineAt(p);
    const col = offset - (line.from + this.extra(line.number));
    return col < line.length
      ? line.text.charAt(col)
      : this.ending(line.number).charAt(col - line.length);
  }
}

// ---- boundaries ------------------------------------------------------------------------------------------------

const isHigh = (c: number) => c >= 0xd800 && c <= 0xdbff;
const isLow = (c: number) => c >= 0xdc00 && c <= 0xdfff;
const CR = 13;
const LF = 10;

/**
 * Lengths of the common prefix `p` and suffix `q` of `a` and `b` (p + q <= the shorter length), backed off so that
 * neither boundary cuts a surrogate pair or (with `crlf`) a CR LF pair in either string. So the change between
 * them, [p, a.length - q) → b.slice(p, b.length - q), starts and ends on whole characters and whole breaks.
 */
export function diffBounds(a: string, b: string, crlf = true): { p: number; q: number } {
  const m = Math.min(a.length, b.length);
  let p = 0;
  while (p < m && a.charCodeAt(p) === b.charCodeAt(p)) p++;
  for (;;) {
    if (p === 0) break;
    const prev = a.charCodeAt(p - 1);
    const pair = isHigh(prev) && (isLow(a.charCodeAt(p)) || isLow(b.charCodeAt(p)));
    const crlfCut = crlf && prev === CR && (a.charCodeAt(p) === LF || b.charCodeAt(p) === LF);
    if (!pair && !crlfCut) break;
    p--;
  }
  let q = 0;
  while (q < m - p && a.charCodeAt(a.length - 1 - q) === b.charCodeAt(b.length - 1 - q)) q++;
  for (;;) {
    if (q === 0) break;
    const sa = a.length - q;
    const sb = b.length - q;
    const first = a.charCodeAt(sa);
    const pair = isLow(first) && (isHigh(a.charCodeAt(sa - 1)) || isHigh(b.charCodeAt(sb - 1)));
    const crlfCut =
      crlf && first === LF && (a.charCodeAt(sa - 1) === CR || b.charCodeAt(sb - 1) === CR);
    if (!pair && !crlfCut) break;
    q--;
  }
  return { p, q };
}

/** The single change turning `a` into `b`, on whole characters and breaks; null when they are equal. */
export function diffOp(a: string, b: string): BodyOp | null {
  if (a === b) return null;
  const { p, q } = diffBounds(a, b);
  return { from: p, to: a.length - q, insert: b.slice(p, b.length - q) };
}

// ---- local editor transaction → body changes -------------------------------------------------------------------

/** A run of whole editor lines [from, to): `to` is the start of the line after the run, or the document end. */
interface LineRun {
  from: number;
  to: number;
}

function lineRun(doc: Text, from: number, to: number): LineRun {
  const end = doc.lineAt(to);
  return {
    from: doc.lineAt(from).from,
    to: end.number < doc.lines ? doc.line(end.number + 1).from : doc.length,
  };
}

function mergeRuns(runs: LineRun[]): LineRun[] {
  runs.sort((x, y) => x.from - y.from);
  const out: LineRun[] = [];
  for (const r of runs) {
    const last = out[out.length - 1];
    if (last && r.from <= last.to) last.to = Math.max(last.to, r.to);
    else out.push({ ...r });
  }
  return out;
}

/**
 * Breaks whose ending changed outside the changed lines: the lines they end are added as runs, so the body gets
 * their exact new bytes too. The editor changes endings outside the changed lines only through effects (exact
 * endings restored by position); new breaks and the merge guard stay inside them. So this scan runs only for a
 * transaction with effects whose endings list changed.
 */
function endingRuns(tr: Transaction, runs: readonly LineRun[]): LineRun[] {
  if (tr.effects.length === 0) return [];
  const before = lineEndings(tr.startState);
  const after = lineEndings(tr.state);
  if (before === after) return [];
  const doc = tr.startState.doc;
  const extra: LineRun[] = [];
  let shift = 0; // new break index - old break index, for breaks past the runs seen so far
  let r = 0;
  let start = 0; // start of old line i + 1 (the line break i ends)
  const lines = doc.iterLines();
  for (let i = 0; i < before.length; i++, start += lines.value.length + 1) {
    lines.next();
    while (r < runs.length && runs[r]!.to <= start) {
      const run = runs[r]!;
      const oldLines = doc.lineAt(run.to).number - doc.lineAt(run.from).number;
      const nFrom = tr.changes.mapPos(run.from, -1);
      const nTo = tr.changes.mapPos(run.to, 1);
      const newLines = tr.state.doc.lineAt(nTo).number - tr.state.doc.lineAt(nFrom).number;
      shift += newLines - oldLines;
      r++;
    }
    const inRun = r < runs.length && runs[r]!.from <= start;
    if (inRun) continue;
    if (before[i] !== after[i + shift]) extra.push(lineRun(doc, start, start));
  }
  return extra;
}

/**
 * The body changes of one local editor transaction, ascending, in body offsets before it. `base0` / `base1` are the
 * body start positions (end of the locked prefix) before and after. Every change covers whole lines in the editor
 * and is then narrowed by `diffBounds`, so the bytes it sends are exactly the editor's (line endings included) and
 * it never cuts a CR LF or a surrogate pair. The prefix is never part of a change.
 */
export function localOps(tr: Transaction, base0: number, base1: number): BodyOp[] {
  if (!tr.docChanged || tr.annotation(prefixReplace)) return [];
  const doc0 = tr.startState.doc;
  const runs: LineRun[] = [];
  tr.changes.iterChanges((fromA, toA) => runs.push(lineRun(doc0, fromA, toA)));
  let merged = mergeRuns(runs);
  const fix = endingRuns(tr, merged);
  if (fix.length) merged = mergeRuns([...merged, ...fix]);

  const map0 = new PositionMap(tr.startState);
  const map1 = new PositionMap(tr.state);
  const b0 = map0.stored(base0);
  const ops: BodyOp[] = [];
  for (const run of merged) {
    const from0 = Math.max(run.from, base0);
    const to0 = Math.max(run.to, base0);
    const from1 = Math.max(tr.changes.mapPos(run.from, -1), base1);
    const to1 = Math.max(tr.changes.mapPos(run.to, 1), base1);
    const before = map0.slice(from0, to0);
    const after = map1.slice(from1, to1);
    const op = diffOp(before, after);
    if (!op) continue;
    const at = map0.stored(from0) - b0;
    ops.push({ from: at + op.from, to: at + op.to, insert: op.insert });
  }
  return ops;
}

// ---- remote body changes → editor transaction -------------------------------------------------------------------

/** True when stored offset `i` of `s` starts a line (LF, CRLF and lone CR breaks). */
export function isLineStart(s: string, i: number): boolean {
  if (i <= 0 || i >= s.length) return true;
  const prev = s.charCodeAt(i - 1);
  return prev === LF || (prev === CR && s.charCodeAt(i) !== LF);
}

/** Editor changes plus exact-ending effects for remote body changes; null when nothing changes. */
export interface RemoteChanges {
  readonly changes: ChangeSpec[];
  readonly effects: StateEffect<unknown>[];
}

/** Lines first .. last (editor line numbers, inclusive) and the body changes inside them. */
interface Region {
  first: number;
  last: number;
  ops: BodyOp[];
}

/**
 * Editor changes for body changes `ops` (ascending, non-overlapping, in body offsets of the text the editor shows
 * now; the editor's body must equal the body before them). Each change is widened to whole editor lines whose
 * boundaries start a line both before and after it, the new bytes of those lines are compared with the old ones,
 * and only the differing middle (on whole characters) is replaced, with the exact ending of every break in the
 * lines. So carets elsewhere on those lines stay where they are, and the editor text equals the new body exactly.
 */
export function remoteChanges(
  state: EditorState,
  base: number,
  ops: readonly BodyOp[],
): RemoteChanges | null {
  if (ops.length === 0) return null;
  const doc = state.doc;
  const map = new PositionMap(state);
  const b0 = map.stored(base);
  const bodyLen = map.storedLength - b0;
  const firstBodyLine = doc.lineAt(base).number;
  const lineOf = (off: number) =>
    doc.lineAt(map.pos(b0 + Math.max(0, Math.min(off, bodyLen)))).number;
  const startOf = (n: number) => Math.max(doc.line(n).from, base);
  const endOf = (n: number) => (n < doc.lines ? doc.line(n + 1).from : doc.length);

  let regions: Region[] = ops.map((op) => ({
    first: lineOf(op.from),
    last: lineOf(op.to),
    ops: [op],
  }));
  const merge = (rs: Region[]): Region[] => {
    const out: Region[] = [];
    for (const r of rs) {
      const prev = out[out.length - 1];
      if (prev && r.first <= prev.last + 1) {
        prev.last = Math.max(prev.last, r.last);
        prev.ops.push(...r.ops);
      } else out.push({ first: r.first, last: r.last, ops: [...r.ops] });
    }
    return out;
  };
  regions = merge(regions);

  /** New bytes of a region: its old bytes with its ops applied. */
  const build = (r: Region) => {
    const from = startOf(r.first);
    const to = endOf(r.last);
    const ys = map.stored(from) - b0;
    const ye = map.stored(to) - b0;
    const old = map.slice(from, to);
    let next = "";
    let at = 0;
    for (const op of r.ops) {
      next += old.slice(at, op.from - ys) + op.insert;
      at = op.to - ys;
    }
    next += old.slice(at);
    return { from, to, ys, ye, old, next };
  };

  // Widen until both boundaries of every region start a line in the old and in the new body.
  for (let grown = true; grown;) {
    grown = false;
    for (const r of regions) {
      for (;;) {
        const { ys, ye, next } = build(r);
        const before = ys > 0 ? map.charAt(b0 + ys - 1) : "";
        const after = ye < bodyLen ? map.charAt(b0 + ye) : "";
        const first = next.length ? next.charAt(0) : after;
        const last = next.length ? next.charAt(next.length - 1) : before;
        const up = before === "\r" && first === "\n" && r.first > firstBodyLine;
        const down = last === "\r" && after === "\n" && r.last < doc.lines;
        if (!up && !down) break;
        if (up) r.first--;
        if (down) r.last++;
        grown = true;
      }
    }
    if (grown) regions = merge(regions);
  }

  const changes: ChangeSpec[] = [];
  const effects: StateEffect<unknown>[] = [];
  let shift = 0; // editor length change of the regions before
  for (const r of regions) {
    const { from, old, next } = build(r);
    if (old === next) continue;
    const a = toLineView(old);
    const b = toLineView(next);
    const { p, q } = diffBounds(a, b, false);
    if (p < a.length - q || p < b.length - q)
      changes.push({ from: from + p, to: from + a.length - q, insert: b.slice(p, b.length - q) });
    // Every break of the region gets its exact ending (also those the narrowed change leaves in place).
    effects.push(replaceExact(from + shift, from + shift, next).effects);
    shift += b.length - a.length;
  }
  return changes.length || effects.length ? { changes, effects } : null;
}

/** The exact body the editor shows: its stored text from `base` on. */
export function editorBody(state: EditorState, base: number): string {
  const map = new PositionMap(state);
  return map.slice(base, state.doc.length);
}

/** The exact prefix the editor shows (before `base`). */
export function editorPrefixText(state: EditorState, base: number): string {
  return new PositionMap(state).slice(0, base);
}

/** Stored length of the editor body (O(1) once the endings were counted). */
export function editorBodyLength(state: EditorState, base: number): number {
  const map = new PositionMap(state);
  return map.storedLength - map.stored(base);
}

/** Annotations of every transaction the binding applies from the live document: outside undo history. */
export const REMOTE_HISTORY = Transaction.addToHistory.of(false);
