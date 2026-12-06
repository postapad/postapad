// Checkbox and label toggles inside a note embed box write back to the note whose text they came from (the embedded
// note, or a note embedded in it). The flattened text the box draws has no offsets into the stored notes, so the
// clicked item is found again by what it says: the same text, counted among the items with that text. The write is
// one conflict-safe save (re-read, plan, save with the rev read); a note that changed underneath is never overwritten.
import { scanNote, planSetLabelResolved, planToggleCheck } from "../views/aggregate";
import { writeBack, type WriteResult } from "../views/writeback";
import { getText, saveText } from "../notes";

export interface ToggleRequest {
  kind: "task" | "label";
  /** Position of the clicked item among the same kind of items drawn in the box. */
  ordinal: number;
  /** The Markdown the box drew. */
  flatText: string;
  /** Note ids to try, the embedded note first. */
  candidates: readonly string[];
  labelNames: readonly string[];
  /** The time to stamp when checking or resolving (null: state only). */
  at: string | null;
}

/** Writes the toggle to the first candidate note that holds the item. */
export async function toggleEmbedItem(
  req: ToggleRequest,
  deps = { getText, saveText },
): Promise<WriteResult> {
  const flat = scanNote("embed", req.flatText, req.labelNames);
  let last: WriteResult = "stale";
  if (req.kind === "task") {
    const want = flat.checks[req.ordinal];
    if (!want) return "stale";
    const nth = flat.checks.slice(0, req.ordinal).filter((c) => c.text === want.text).length;
    for (const id of req.candidates) {
      last = await writeBack(deps, id, (text) => {
        const hit = scanNote(id, text, req.labelNames).checks.filter((c) => c.text === want.text)[
          nth
        ];
        if (hit?.checked !== want.checked) return null;
        return planToggleCheck(text, hit, req.at, req.labelNames);
      });
      if (last !== "stale") return last;
    }
    return last;
  }
  const want = flat.labels[req.ordinal];
  if (!want) return "stale";
  const same = (l: { name: string; snippet: string }): boolean =>
    l.name === want.name && l.snippet === want.snippet;
  const nth = flat.labels.slice(0, req.ordinal).filter(same).length;
  for (const id of req.candidates) {
    last = await writeBack(deps, id, (text) => {
      const hit = scanNote(id, text, req.labelNames).labels.filter(same)[nth];
      if (hit?.resolved !== want.resolved) return null;
      return planSetLabelResolved(text, req.labelNames, hit, !hit.resolved, req.at);
    });
    if (last !== "stale") return last;
  }
  return last;
}
