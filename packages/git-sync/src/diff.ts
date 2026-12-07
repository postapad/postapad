// Tree diff of two flattened trees (docs/GIT-SYNC.md section 5.5): which paths differ.

import { compareCodeUnits } from "./bytes";
import type { GitFileMode, GitSha } from "./transport";

/** A file of a flattened tree. */
export interface TreeFile {
  readonly path: string;
  readonly sha: GitSha;
  readonly mode: GitFileMode;
}

export type TreeDiffEntry =
  | { readonly kind: "added"; readonly path: string; readonly to: TreeFile }
  | {
      readonly kind: "modified";
      readonly path: string;
      readonly from: TreeFile;
      readonly to: TreeFile;
    }
  | { readonly kind: "deleted"; readonly path: string; readonly from: TreeFile };

/** Differences from `from` to `to` in UTF-16 code unit path order. A mode change is a modification. */
export function diffTrees(
  from: Iterable<TreeFile>,
  to: Iterable<TreeFile>,
): readonly TreeDiffEntry[] {
  const a = new Map<string, TreeFile>();
  for (const f of from) a.set(f.path, f);
  const b = new Map<string, TreeFile>();
  for (const f of to) b.set(f.path, f);
  const out: TreeDiffEntry[] = [];
  for (const [path, t] of b) {
    const f = a.get(path);
    if (f === undefined) out.push({ kind: "added", path, to: t });
    else if (f.sha !== t.sha || f.mode !== t.mode)
      out.push({ kind: "modified", path, from: f, to: t });
  }
  for (const [path, f] of a) if (!b.has(path)) out.push({ kind: "deleted", path, from: f });
  return out.sort((x, y) => compareCodeUnits(x.path, y.path));
}
