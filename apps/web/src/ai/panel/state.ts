// UI state of the AI panel and its dialog (in memory only). The panel starts hidden; the dialog is either the
// "ask AI" prompt form or the provider/model picker that `startAiJob` opens when the target is "Ask each time".
// Where the panel is placed is a setting (placement.ts); whether its own window is open is known from that window's
// lock (detach.ts) and kept here.
import type { StartAiJobOptions, Target } from "./start";

export type AiDialog =
  | { kind: "prompt" }
  | { kind: "pick"; opts: StartAiJobOptions; resolve: (t: Target | null) => void }
  /** A web search query waiting for the user: Allow (maybe edited) resolves with the query, Stop with null. */
  | { kind: "web-ask"; query: string; resolve: (query: string | null) => void };

let visible = false;
let windowOpen = false;
let dialog: AiDialog | null = null;
const listeners = new Set<() => void>();
const notify = (): void => listeners.forEach((fn) => fn());

export const subscribeAiPanel = (fn: () => void): (() => void) => {
  listeners.add(fn);
  return () => listeners.delete(fn);
};

export const isAiPanelVisible = (): boolean => visible;
export function setAiPanelVisible(v: boolean): void {
  if (v === visible) return;
  visible = v;
  notify();
}
export const toggleAiPanel = (): void => setAiPanelVisible(!visible);

/** The panel's own window is open (it holds its lock); the main window then draws no panel. */
export const isAiPanelWindowOpen = (): boolean => windowOpen;
export function setAiPanelWindowOpen(v: boolean): void {
  if (v === windowOpen) return;
  windowOpen = v;
  notify();
}
/** The user can see the panel somewhere: docked and shown, or in its own window. */
export const isAiPanelShown = (): boolean => visible || windowOpen;

export const getAiDialog = (): AiDialog | null => dialog;
export function openAiDialog(d: AiDialog): void {
  // A picker or a search question that is replaced is a dismissed one.
  if (dialog?.kind === "pick" || dialog?.kind === "web-ask") dialog.resolve(null);
  dialog = d;
  notify();
}
/** Shows a web search query and waits for the user: the query to search (possibly edited) or null (Stop). */
export const askWebQuery = (query: string): Promise<string | null> =>
  new Promise((resolve) => openAiDialog({ kind: "web-ask", query, resolve }));

export function closeAiDialog(): void {
  if (dialog === null) return;
  const d = dialog;
  dialog = null;
  if (d.kind === "pick" || d.kind === "web-ask") d.resolve(null); // no-op when already resolved
  notify();
}

/** Test hook. */
export function resetAiPanelStateForTests(): void {
  visible = false;
  windowOpen = false;
  dialog = null;
  listeners.clear();
}
