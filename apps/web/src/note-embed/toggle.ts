// Checkbox and label toggles inside a note embed box write back to the note whose text they came from (the embedded
// note, or a note embedded in it). The flattened text the box draws has no offsets into the stored notes, so before
// flattening every line that holds a checkbox or label gets an invisible origin mark (note id and line in that note).
// The clicked item is then written exactly where its mark says, never found again by its text. The write is one
// conflict-safe save (re-read, plan, save with the rev read); a note that changed underneath is never overwritten.
import { scanNote, planSetLabelResolved, planToggleCheck } from "../views/aggregate";
import { noteWriteDeps } from "../views/store";
import { writeBack, type WriteDeps, type WriteResult } from "../views/writeback";

const MARK_OPEN = "";
const MARK_CLOSE = "";
const MARK_RE = /([^]*)/g;
const BREAK = /\r\n|\n|\r/;

/** `body` of the note `id` with an origin mark at the end of each line that holds a checkbox or a label. */
export function markOrigins(id: string, body: string, labelNames: readonly string[]): string {
  const scan = scanNote(id, body, labelNames);
  const lines = new Set<number>([
    ...scan.checks.map((c) => c.line),
    ...scan.labels.map((l) => l.line),
  ]);
  if (lines.size === 0) return body;
  // Even entries are line texts, odd entries the breaks between them.
  const parts = body.split(/(\r\n|\n|\r)/);
  for (let n = 0; n * 2 < parts.length; n++)
    if (lines.has(n)) parts[n * 2] = `${parts[n * 2] ?? ""}${MARK_OPEN}${id}:${n}${MARK_CLOSE}`;
  return parts.join("");
}

/** `text` without origin marks. */
export const stripOrigins = (text: string): string => text.replace(MARK_RE, "");

export interface ToggleRequest {
  kind: "task" | "label";
  /** Position of the clicked item among the same kind of items drawn in the box. */
  ordinal: number;
  /** The Markdown the box drew, with the origin marks of `markOrigins` still in it. */
  markedText: string;
  labelNames: readonly string[];
  /** The time to stamp when checking or resolving (null: state only). */
  at: string | null;
  /** When a task is done, the base of a `when done` recurrence (FORMAT.md 6.8); absent: `at`. */
  doneAt?: string | null;
}

/** Writes the toggle to the note and line the clicked item came from; "stale" when that cannot be told. */
export async function toggleEmbedItem(
  req: ToggleRequest,
  deps: WriteDeps = noteWriteDeps,
): Promise<WriteResult> {
  const flat = scanNote("embed", stripOrigins(req.markedText), req.labelNames);
  const hits = req.kind === "task" ? flat.checks : flat.labels;
  const want = hits[req.ordinal];
  if (!want) return "stale";
  const markLine = req.markedText.split(BREAK)[want.line] ?? "";
  MARK_RE.lastIndex = 0;
  const mark = MARK_RE.exec(markLine)?.[1];
  const colon = mark?.lastIndexOf(":") ?? -1;
  if (!mark || colon < 1) return "stale";
  const id = mark.slice(0, colon);
  const srcLine = Number(mark.slice(colon + 1));
  if (!Number.isInteger(srcLine)) return "stale";
  // Position among the items of this kind on the same line (a line may hold several labels).
  const nth = hits.slice(0, req.ordinal).filter((h) => h.line === want.line).length;
  if (req.kind === "task") {
    const w = flat.checks[req.ordinal]!;
    return writeBack(deps, id, (text) => {
      const hit = scanNote(id, text, req.labelNames).checks.filter((c) => c.line === srcLine)[nth];
      if (hit?.text !== w.text || hit.checked !== w.checked) return null;
      return planToggleCheck(text, hit, req.at, req.labelNames, req.doneAt ?? null);
    });
  }
  const w = flat.labels[req.ordinal]!;
  return writeBack(deps, id, (text) => {
    const hit = scanNote(id, text, req.labelNames).labels.filter((l) => l.line === srcLine)[nth];
    if (hit?.name !== w.name || hit.snippet !== w.snippet || hit.resolved !== w.resolved)
      return null;
    return planSetLabelResolved(text, req.labelNames, hit, !hit.resolved, req.at);
  });
}
