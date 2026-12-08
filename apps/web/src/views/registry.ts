// The view registry: every view of the right-hand slot (built-in or, later, a plugin's) registers here.
// The store, the pane and the view bar read this list instead of a fixed set of kinds.
import type { ComponentChild } from "preact";
import type { WriteResult } from "./writeback";

export type ViewPlacement = "side" | "pane";

/** What a view receives when it is shown. */
export interface ViewContext {
  /** Plans a guarded edit of one note and saves it (flush, read with rev, save, one retry). */
  run: (plan: (text: string) => string | null, id: string) => void;
  /** Shows the outcome of a write in the pane's status line. */
  report: (result: WriteResult) => void;
}

export interface ViewDef {
  id: string;
  title: () => string;
  /** Where the view may be shown: the side panel, the whole main pane, or both. */
  placement: readonly ViewPlacement[];
  mount: (ctx: ViewContext) => ComponentChild;
  /** The view reads labels, checkboxes and dates from every note, so the roll-up index runs while it is open. */
  rollup?: boolean;
  /** Shows a loading line until the first roll-up pass has read some notes. */
  waitForRollup?: boolean;
}

const views = new Map<string, ViewDef>();

/** Registers a view (a later registration of the same id replaces the earlier one). Returns an unregister function. */
export function registerView(def: ViewDef): () => void {
  views.set(def.id, def);
  return () => {
    if (views.get(def.id) === def) views.delete(def.id);
  };
}
export const getView = (id: string): ViewDef | undefined => views.get(id);
export const listViews = (): ViewDef[] => [...views.values()];
