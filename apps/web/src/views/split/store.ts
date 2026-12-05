// State of the split/merge view: which note is shown, how it is cut, split or merged. Read-only: the text
// comes from the notes store and is never written back.
import { getText, getEntry, subscribeNotes } from "../../notes/store";
import { splitByHeadings, type SplitResult } from "./model";

export type SplitMode = "split" | "merged";

interface SplitState {
  noteId: string | null;
  title: string;
  untitled: boolean;
  mode: SplitMode;
  /** 0 = the shallowest heading level of the note. */
  level: number;
  result: SplitResult | null;
  loading: boolean;
  failed: boolean;
}

let state: SplitState = {
  noteId: null,
  title: "",
  untitled: false,
  mode: "split",
  level: 0,
  result: null,
  loading: false,
  failed: false,
};
let token = 0;
const listeners = new Set<() => void>();
const publish = (patch: Partial<SplitState>): void => {
  state = { ...state, ...patch };
  listeners.forEach((fn) => fn());
};

export const getSplitState = (): SplitState => state;
export function subscribeSplit(fn: () => void): () => void {
  listeners.add(fn);
  return () => listeners.delete(fn);
}

/** Shows the note `id` (re-reads its text). */
export async function showSplit(id: string | null, keepLevel = false): Promise<void> {
  const mine = ++token;
  if (id === null) {
    publish({ noteId: null, result: null, loading: false, failed: false });
    return;
  }
  const e = getEntry(id);
  publish({
    noteId: id,
    level: keepLevel ? state.level : 0,
    title: e?.title ?? "",
    untitled: e?.untitled ?? false,
    loading: true,
    failed: false,
  });
  try {
    const { text, rev } = await getText(id);
    if (mine !== token) return;
    rawText = text;
    shownRev = rev;
    publish({ result: splitByHeadings(text, state.level), loading: false });
  } catch {
    if (mine === token) publish({ result: null, loading: false, failed: true });
  }
}

let rawText = "";
let shownRev = "";

/** Re-reads the shown note when its stored text changed (an edit, another tab). */
export function followNotes(): () => void {
  return subscribeNotes(() => {
    const e = state.noteId === null ? undefined : getEntry(state.noteId);
    if (e && e.rev !== shownRev && !state.loading) void showSplit(e.id, true);
  });
}

export function setSplitLevel(level: number): void {
  state = { ...state, level };
  publish({ result: splitByHeadings(rawText, level) });
}
export const setSplitMode = (mode: SplitMode): void => publish({ mode });
