// Small hooks and re-exports over the notes store, so the dashboard files import one place.
import { useEffect, useState } from "preact/hooks";
import { subscribeNotes } from "../../notes/store";

export { canWrite, getBackend, allEntries, getNotesState } from "../../notes/store";

/** Re-renders on every notes store notification. */
export function useNotesRevision(): void {
  const [, set] = useState(0);
  useEffect(() => {
    const bump = () => set((n) => n + 1);
    bump();
    return subscribeNotes(bump);
  }, []);
}
