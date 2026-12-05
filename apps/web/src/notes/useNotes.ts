import { useEffect, useState } from "preact/hooks";
import { subscribeSettings } from "../settings";
import { getNotesState, subscribeNotes, type NotesState } from "./store";

/** Re-render on any change of the notes state or the persisted sort. */
export function useNotes(): NotesState {
  const [, setN] = useState(0);
  useEffect(() => {
    const bump = () => setN((n) => n + 1);
    const offs = [subscribeNotes(bump), subscribeSettings(bump)];
    bump();
    return () => offs.forEach((off) => off());
  }, []);
  return getNotesState();
}
