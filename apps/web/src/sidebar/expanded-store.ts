// Which groups are open in the tree. One copy per main window, remembered in localStorage; the sidebar tree reads and
// writes it, and the group window gets it in every snapshot and asks the main window to change it (one owner).
import { useEffect, useState } from "preact/hooks";
import { EXPANDED_KEY, parseExpanded, pruneExpanded, serializeExpanded } from "./groups";

let current: Set<string> | null = null;
const listeners = new Set<() => void>();

function read(): Set<string> {
  try {
    return parseExpanded(localStorage.getItem(EXPANDED_KEY));
  } catch {
    return new Set();
  }
}

export function getExpanded(): ReadonlySet<string> {
  current ??= read();
  return current;
}

/** Sets the open groups; what is remembered keeps only groups in `live` (deleted ones do not pile up). */
export function setExpanded(next: ReadonlySet<string>, live?: readonly string[]): void {
  current = new Set(next);
  try {
    localStorage.setItem(
      EXPANDED_KEY,
      serializeExpanded(live ? pruneExpanded(current, live) : current),
    );
  } catch {
    // Not remembered; the tree still works.
  }
  listeners.forEach((fn) => fn());
}

export const subscribeExpanded = (fn: () => void): (() => void) => {
  listeners.add(fn);
  return () => void listeners.delete(fn);
};

export function useExpandedGroups(): ReadonlySet<string> {
  const [, bump] = useState(0);
  useEffect(() => subscribeExpanded(() => bump((n) => n + 1)), []);
  return getExpanded();
}
