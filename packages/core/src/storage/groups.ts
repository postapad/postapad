// Group path helpers (docs/STORAGE.md §3 Groups). A group is a `/`-separated folder path;
// `""` is the vault root. Two spellings are the same folder when their `groupKey`s are
// equal (NFC + case folding per segment). Pure TypeScript: no DOM, Node or Electron APIs.

import type { GroupPath } from "../format/types";
import { groupKey } from "./validate";

/** The parent folder: `"a/b"` → `"a"`, `"a"` → `""`, `""` → `""`. */
export function groupParent(path: GroupPath): GroupPath {
  const i = path.lastIndexOf("/");
  return i < 0 ? "" : path.slice(0, i);
}

/** The last segment, shown as the folder name: `"a/b"` → `"b"`; `""` → `""`. */
export function groupLeaf(path: GroupPath): string {
  return path.slice(path.lastIndexOf("/") + 1);
}

/** `parent` + `/` + `name`, or `name` when `parent` is the root. Does not validate. */
export function groupJoin(parent: GroupPath, name: string): GroupPath {
  return parent === "" ? name : `${parent}/${name}`;
}

/**
 * Whether `path` is the folder `root` or inside it, ignoring case and normalization.
 * Every path is inside the vault root `""`. `"ab"` is not inside `"a"`.
 */
export function isInGroup(path: GroupPath, root: GroupPath): boolean {
  if (root === "") return true;
  const k = groupKey(path);
  const r = groupKey(root);
  return k === r || k.startsWith(r + "/");
}
