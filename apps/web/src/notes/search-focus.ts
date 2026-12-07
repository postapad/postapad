// "Search all notes" from the keyboard: asks the sidebar search box to take focus. The box may not exist yet (the
// sidebar is hidden and about to be shown), so an unanswered request waits until a box subscribes. No timers.
const listeners = new Set<() => void>();
let pending = false;

/** Asks the sidebar search box to take focus now, or as soon as it exists. */
export function requestNoteSearchFocus(): void {
  if (listeners.size === 0) {
    pending = true;
    return;
  }
  listeners.forEach((fn) => fn());
}

/** The search box subscribes to focus requests; one that arrived earlier is answered at once. */
export function onNoteSearchFocus(fn: () => void): () => void {
  listeners.add(fn);
  if (pending) {
    pending = false;
    fn();
  }
  return () => void listeners.delete(fn);
}
