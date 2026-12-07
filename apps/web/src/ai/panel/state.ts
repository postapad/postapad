// UI state of the AI panel and its dialog (in memory only). The panel starts hidden; the dialog is either the
// "ask AI" prompt form or the provider/model picker that `startAiJob` opens when the target is "Ask each time".
// Where the panel is placed is a setting (placement.ts); whether its own window is open is known from that window's
// lock (detach.ts) and kept here.
import type { StartAiJobOptions, Target } from "./start";

export type AiDialog =
  | { kind: "prompt" }
  | { kind: "pick"; opts: StartAiJobOptions; resolve: (t: Target | null) => void };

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
  // A picker that is replaced is a dismissed one.
  if (dialog?.kind === "pick") dialog.resolve(null);
  dialog = d;
  notify();
}
export function closeAiDialog(): void {
  if (dialog === null) return;
  const d = dialog;
  dialog = null;
  if (d.kind === "pick") d.resolve(null); // no-op when already resolved with a target
  notify();
}

/** Test hook. */
export function resetAiPanelStateForTests(): void {
  visible = false;
  windowOpen = false;
  dialog = null;
  listeners.clear();
}
