// A one-shot request to put the caret on a line of a note: made by views that list text found in notes
// (labels, checkboxes), consumed by the editor binding once that note is shown.
export interface RevealRequest {
  id: string;
  /** 0-based line of the note body (the part after the frontmatter). */
  line: number;
  /** A passage to select instead of a line: offsets into the body as the editor shows it (a line break is one character). */
  range?: { from: number; to: number };
}

let pending: RevealRequest | null = null;
const listeners = new Set<() => void>();

export function requestReveal(req: RevealRequest): void {
  pending = req;
  listeners.forEach((fn) => fn());
}

/** The pending request when it is for note `id`; it is cleared. */
export function takeReveal(id: string): RevealRequest | null {
  if (pending?.id !== id) return null;
  const r = pending;
  pending = null;
  return r;
}

export function subscribeReveal(fn: () => void): () => void {
  listeners.add(fn);
  return () => listeners.delete(fn);
}

/** Offset of the start of body line `line` in `view` (the "\n"-separated line view); `bodyStart` is where the body begins. */
export function lineOffset(view: string, bodyStart: number, line: number): number {
  let pos = bodyStart;
  for (let n = 0; n < line; n++) {
    const next = view.indexOf("\n", pos);
    if (next < 0) return view.length;
    pos = next + 1;
  }
  return pos;
}
