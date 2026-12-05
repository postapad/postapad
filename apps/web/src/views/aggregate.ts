// Pure, DOM-free aggregation for the cross-note views: scan one note into label and checkbox hits,
// group them, and plan byte-exact write-backs. Hits carry the index core's edit functions expect.
import {
  findCheckboxes,
  findLabels,
  markdownBody,
  parseNote,
  resolveNoteLabel,
  toggleNoteCheckbox,
  unresolveNoteLabel,
} from "@postapad/core";

export interface LabelHit {
  noteId: string;
  /** Position among all labels of the note (the index core's resolve/unresolve take). */
  index: number;
  name: string;
  resolved: boolean;
  line: number;
  snippet: string;
}

export interface CheckHit {
  noteId: string;
  /** Position among all checkboxes of the note (the index core's toggle takes). */
  index: number;
  checked: boolean;
  line: number;
  text: string;
  /** Defined labels that appear on the same line. */
  labels: string[];
}

export interface NoteScan {
  labels: LabelHit[];
  checks: CheckHit[];
}

const MAX_SNIPPET = 140;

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
  const body = markdownBody(parseNote(text)); // empty for a code note: no labels or checkboxes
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
  const labelOccs = findLabels(body, labelNames);
  const labels: LabelHit[] = labelOccs.map((o, index) => {
    const [a, b] = lineBounds(body, o.from);
    return {
      noteId,
      index,
      name: o.name,
      resolved: o.resolved,
      line: lineOf(o.from),
      snippet: snippetOf(body.slice(a, b)),
    };
  });
  const checks: CheckHit[] = findCheckboxes(body).map((c, index) => {
    const [a, b] = lineBounds(body, c.from);
    const here = labelOccs.filter((o) => o.from >= a && o.to <= b).map((o) => o.name);
    return {
      noteId,
      index,
      checked: c.checked,
      line: c.line,
      text: c.text,
      labels: [...new Set(here)],
    };
  });
  return { labels, checks };
}

export interface ScannedNote {
  id: string;
  title: string;
  untitled: boolean;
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
): LabelGroup[] {
  const groups = new Map<string, LabelGroup>();
  for (const name of labelNames) groups.set(name, { name, open: [], resolved: [] });
  for (const note of notes)
    for (const hit of note.scan.labels) {
      const g = groups.get(hit.name);
      if (g) (hit.resolved ? g.resolved : g.open).push({ note, hit });
    }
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
  return { open, done };
}

/** Write-back planning. Returns the new note text, or `null` when the note no longer matches what was shown. */
export function planToggleCheck(text: string, hit: CheckHit): string | null {
  const now = scanNote(hit.noteId, text, []).checks[hit.index];
  if (!now || now.checked !== hit.checked || now.text !== hit.text) return null;
  const next = toggleNoteCheckbox(text, hit.index);
  return next === text ? null : next;
}

export function planSetLabelResolved(
  text: string,
  labelNames: readonly string[],
  hit: LabelHit,
  resolve: boolean,
): string | null {
  const now = scanNote(hit.noteId, text, labelNames).labels[hit.index];
  if (!now || now.name !== hit.name || now.resolved !== hit.resolved || now.snippet !== hit.snippet)
    return null;
  const next = resolve
    ? resolveNoteLabel(text, labelNames, hit.index)
    : unresolveNoteLabel(text, labelNames, hit.index);
  return next === text ? null : next;
}
