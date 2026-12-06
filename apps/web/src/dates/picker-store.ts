// Which date the date picker is editing (the picker is one dialog for the whole app).
import type { DateKind } from "@postapad/core";
import type { EditorAdapter } from "../editor/adapter";

/** A line of the open note (the one holding `pos`), or the whole note (its frontmatter `due` / `start`). */
export type PickerTarget =
  | { scope: "line"; kind: DateKind; pos: number; editor: EditorAdapter }
  | { scope: "note"; kind: DateKind };

let target: PickerTarget | null = null;
let after: (() => void | Promise<void>) | null = null;
const listeners = new Set<() => void>();

export const getPickerTarget = (): PickerTarget | null => target;
export function subscribePicker(fn: () => void): () => void {
  listeners.add(fn);
  return () => listeners.delete(fn);
}
export function openDatePicker(next: PickerTarget): void {
  target = next;
  listeners.forEach((fn) => fn());
}
/**
 * Close the picker. `then` runs once the dialog is closed and focus has been given back, so a write that moves focus
 * (the editor) is never undone by the dialog restoring focus afterwards.
 */
export function closeDatePicker(then?: () => void | Promise<void>): void {
  if (target === null) return;
  target = null;
  after = then ?? null;
  listeners.forEach((fn) => fn());
}

/** The action to run after the close (taken once). */
export function takeAfterClose(): (() => void | Promise<void>) | null {
  const a = after;
  after = null;
  return a;
}
