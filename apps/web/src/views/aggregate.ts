// Pure, DOM-free aggregation for the cross-note views: scan one note into label and checkbox hits,
// group them, and plan byte-exact write-backs. Hits carry the index core's edit functions expect.
import {
  findCheckboxes,
  findDatedItems,
  noteLabelSet,
  type DatedItem,
  findLabelMatches,
  markdownBody,
  parseNote,
  resolveNoteLabel,
  stripStamps,
  toggleNoteCheckbox,
  unresolveNoteLabel,
} from "@postapad/core";

export interface LabelHit {
  noteId: string;
  /** Position among all labels of the note (the index core's resolve/unresolve take). */
  index: number;
  name: string;
  resolved: boolean;
  /** The time the label was resolved, as written in the note (docs/FORMAT.md 6.4); null when unknown. */
  resolvedAt: string | null;
  line: number;
  /** The line of the label without its resolve stamps. */
  snippet: string;
}

export interface CheckHit {
  noteId: string;
  /** Position among all checkboxes of the note (the index core's toggle takes). */
  index: number;
  checked: boolean;
  /** The time the box was checked, as written in the note; null when open or unknown. */
  resolvedAt: string | null;
  line: number;
  /** The item text without its resolve stamp. */
  text: string;
  /** Defined labels that appear on the same line. */
  labels: string[];
}

export interface NoteScan {
  labels: LabelHit[];
  checks: CheckHit[];
  /** The dated lines of the body (a due or start mark at the end of a line, docs/FORMAT.md 6.7). */
  dated: DatedItem[];
  /** The note's own `start` and `due` (frontmatter), as written; null when absent. */
  start: string | null;
  due: string | null;
}

const MAX_SNIPPET = 140;

/**
 * A resolve time (date or date-time with an offset, docs/FORMAT.md 6.4) as milliseconds; a date alone is
 * midnight local time. NaN for anything else.
 */
export function stampMillis(at: string): number {
  const date = /^(\d{4})-(\d{2})-(\d{2})$/.exec(at);
  if (date) return new Date(Number(date[1]), Number(date[2]) - 1, Number(date[3])).getTime();
  return Date.parse(at);
}

/** Order of the resolved lists: newest first (default) or oldest first. Items without a time are always last. */
export type ResolveOrder = "newest" | "oldest";

/** Sorted by resolve time; items without a (readable) time last, in their given order. */
function byResolveTime<T>(
  rows: T[],
  at: (r: T) => string | null,
  order: ResolveOrder = "newest",
): T[] {
  const ms = (r: T): number => {
    const v = at(r);
    return v === null ? NaN : stampMillis(v);
  };
  return rows
    .map((r, i) => ({ r, i, m: ms(r) }))
    .sort((a, b) => {
      const an = Number.isNaN(a.m);
      const bn = Number.isNaN(b.m);
      if (an || bn) return an === bn ? a.i - b.i : an ? 1 : -1;
      return (order === "newest" ? b.m - a.m : a.m - b.m) || a.i - b.i;
    })
    .map((x) => x.r);
}

function lineBounds(body: string, pos: number): [number, number] {
  let a = pos;
  while (a > 0 && body[a - 1] !== "\n" && body[a - 1] !== "\r") a--;
  let b = pos;
  while (b < body.length && body[b] !== "\n" && body[b] !== "\r") b++;
  return [a, b];
}

function snippetOf(line: string): string {
  const s = line.trim();
  return s.length > MAX_SNIPPET ? s.slice(0, MAX_SNIPPET - 1) + "…" : s;
}

export function scanNote(noteId: string, text: string, labelNames: readonly string[]): NoteScan {
  const parsed = parseNote(text);
  const body = markdownBody(parsed); // empty for a code note: no labels or checkboxes
  let lineNo = 0;
  let lineAt = 0;
  const lineOf = (pos: number): number => {
    // Offsets arrive in ascending order; count line breaks incrementally (CRLF is one break).
    for (; lineAt < pos; lineAt++) {
      const c = body[lineAt];
      if (c === "\n" || (c === "\r" && body[lineAt + 1] !== "\n")) lineNo++;
    }
    return lineNo;
  };
  const labelOccs = findLabelMatches(body, labelNames);
  const labels: LabelHit[] = labelOccs.map((o, index) => {
    const [a, b] = lineBounds(body, o.from);
    return {
      noteId,
      index,
      name: o.name,
      resolved: o.resolved,
      resolvedAt: o.resolvedAt,
      line: lineOf(o.from),
      snippet: snippetOf(stripStamps(body.slice(a, b))),
    };
  });
  const checks: CheckHit[] = findCheckboxes(body).map((c, index) => {
    const [a, b] = lineBounds(body, c.from);
    const here = labelOccs.filter((o) => o.from >= a && o.to <= b).map((o) => o.name);
    return {
      noteId,
      index,
      checked: c.checked,
      resolvedAt: c.resolvedAt,
      line: c.line,
      text: stripStamps(c.text),
      labels: [...new Set(here)],
    };
  });
  const known = parsed.metadata.known;
  return {
    labels,
    checks,
    // A dated line's labels are judged with the note's own label set (its local labels too, FORMAT.md 6.2).
    dated: findDatedItems(body, noteLabelSet(known, labelNames)),
    start: known.start ?? null,
    due: known.due ?? null,
  };
}

export interface ScannedNote {
  id: string;
  title: string;
  untitled: boolean;
  /** Archived notes are never overdue. */
  archived?: boolean;
  scan: NoteScan;
}

export interface LabelGroup {
  name: string;
  open: { note: ScannedNote; hit: LabelHit }[];
  resolved: { note: ScannedNote; hit: LabelHit }[];
}

/** One group per defined label (in definition order), including labels with no occurrence. */
export function groupLabels(
  notes: readonly ScannedNote[],
  labelNames: readonly string[],
  order: ResolveOrder = "newest",
): LabelGroup[] {
  const groups = new Map<string, LabelGroup>();
  for (const name of labelNames) groups.set(name, { name, open: [], resolved: [] });
  for (const note of notes)
    for (const hit of note.scan.labels) {
      const g = groups.get(hit.name);
      if (g) (hit.resolved ? g.resolved : g.open).push({ note, hit });
    }
  for (const g of groups.values())
    g.resolved = byResolveTime(g.resolved, (r) => r.hit.resolvedAt, order);
  return [...groups.values()];
}

export interface CheckFilter {
  noteId: string | null;
  label: string | null;
}

export interface CheckRow {
  note: ScannedNote;
  hit: CheckHit;
}

export function filterChecks(
  notes: readonly ScannedNote[],
  f: CheckFilter,
  order: ResolveOrder = "newest",
): { open: CheckRow[]; done: CheckRow[] } {
  const open: CheckRow[] = [];
  const done: CheckRow[] = [];
  for (const note of notes) {
    if (f.noteId !== null && note.id !== f.noteId) continue;
    for (const hit of note.scan.checks) {
      if (f.label !== null && !hit.labels.includes(f.label)) continue;
      (hit.checked ? done : open).push({ note, hit });
    }
  }
  return { open, done: byResolveTime(done, (r) => r.hit.resolvedAt, order) };
}

/** Write-back planning. Returns the new note text, or `null` when the note no longer matches what was shown. */
export function planToggleCheck(
  text: string,
  hit: CheckHit,
  /** The time to stamp when checking (null: state only); unchecking removes the stamp. */
  at: string | null = null,
  labelNames: readonly string[] = [],
  /** When the task is done, the base of a `when done` recurrence (FORMAT.md 6.8); null: `at`. */
  doneAt: string | null = null,
): string | null {
  const now = scanNote(hit.noteId, text, labelNames).checks[hit.index];
  if (now?.checked !== hit.checked || now.text !== hit.text) return null;
  const next = toggleNoteCheckbox(text, hit.index, at, labelNames, doneAt);
  return next === text ? null : next;
}

export function planSetLabelResolved(
  text: string,
  labelNames: readonly string[],
  hit: LabelHit,
  resolve: boolean,
  at: string | null = null,
): string | null {
  const now = scanNote(hit.noteId, text, labelNames).labels[hit.index];
  if (now?.name !== hit.name || now.resolved !== hit.resolved || now.snippet !== hit.snippet)
    return null;
  const next = resolve
    ? resolveNoteLabel(text, labelNames, hit.index, at)
    : unresolveNoteLabel(text, labelNames, hit.index);
  return next === text ? null : next;
}
