// A replacement in a body and how a list of them is applied (shared by the edit modules).
// Pure TypeScript: no DOM, Node or Electron APIs.

/** One replacement in a body: `[from, to)` becomes `insert`. */
export interface TextChange {
  readonly from: number;
  readonly to: number;
  readonly insert: string;
}

/** Applies ascending, non-overlapping changes to `text`. */
export function applyChanges(text: string, changes: readonly TextChange[]): string {
  let out = "";
  let at = 0;
  for (const c of changes) {
    out += text.slice(at, c.from) + c.insert;
    at = c.to;
  }
  return out + text.slice(at);
}
