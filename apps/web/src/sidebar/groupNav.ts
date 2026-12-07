// Going back out of a group in the sidebar: one level up, or to all notes from a top-level group.
import { groupParent } from "@postapad/core";
import { isImeProcessKey } from "../ime-key";

/** The filter one level up: `"a/b"` → `"a"`, a top-level group or "No group" → `null` (all notes). */
export function groupUp(filter: string): string | null {
  const parent = groupParent(filter);
  return parent === "" ? null : parent;
}

/** One entry of the breadcrumb: `path === null` is the root ("All notes"). */
export interface FilterCrumb {
  name: string | null;
  path: string | null;
}

/** The crumbs for a filter, root first: `"a/b"` → All notes › a › b; `""` → All notes › No group. */
export function filterCrumbs(filter: string): FilterCrumb[] {
  const out: FilterCrumb[] = [{ name: null, path: null }];
  if (filter === "") return [...out, { name: "", path: "" }];
  let path = "";
  for (const name of filter.split("/")) {
    path = path === "" ? name : `${path}/${name}`;
    out.push({ name, path });
  }
  return out;
}

interface UpKeyEvent {
  key: string;
  altKey: boolean;
  ctrlKey: boolean;
  metaKey: boolean;
  shiftKey: boolean;
  isComposing?: boolean;
}

/** Backspace or Alt+Left (never while composing text). */
export function isGroupUpKey(e: UpKeyEvent & { keyCode?: number }): boolean {
  if (e.isComposing || isImeProcessKey(e as KeyboardEvent)) return false;
  if (e.ctrlKey || e.metaKey || e.shiftKey) return false;
  if (e.key === "Backspace") return !e.altKey;
  return e.key === "ArrowLeft" && e.altKey;
}

/** True for a place where the key is text editing (or belongs to a note row). */
export function typingTarget(el: Element | null): boolean {
  return !!el?.closest(
    "input, textarea, select, [contenteditable], [contenteditable=''], dialog[open]",
  );
}
