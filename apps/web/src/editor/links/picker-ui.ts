// State of the note picker (one at a time): who is waiting for a choice. Not persisted.
import { useEffect, useState } from "preact/hooks";
import type { LinkChoice } from "./link-edit";

/** What the picker offers besides the list. */
export interface PickOptions {
  /** Show a "show the note inline" checkbox (a link can be written as an embed). */
  offerEmbed?: boolean;
  /** The checkbox starts checked. */
  embed?: boolean;
}

let waiting: ((choice: LinkChoice | null) => void) | null = null;
let options: PickOptions = {};
export const getPickOptions = (): PickOptions => options;
const listeners = new Set<() => void>();
const notify = () => listeners.forEach((fn) => fn());

/** Open the picker; resolves with the chosen note, or null when it is closed without a choice. */
export function pickNote(opts: PickOptions = {}): Promise<LinkChoice | null> {
  waiting?.(null);
  options = opts;
  return new Promise((resolve) => {
    waiting = resolve;
    notify();
  });
}

let closeDialog: (() => void) | null = null;
/** The dialog registers how to close itself right away (so focus is back in the editor before the edit lands). */
export function setPickerCloser(fn: (() => void) | null): void {
  closeDialog = fn;
}

/** Close the picker with `choice` (null = cancelled). */
export function finishPick(choice: LinkChoice | null): void {
  const done = waiting;
  waiting = null;
  closeDialog?.();
  done?.(choice);
  notify();
}

export const isPickerOpen = (): boolean => waiting !== null;

/** Re-renders on every change (also a close and reopen within one frame). */
export function usePickerOpen(): boolean {
  const [, setN] = useState(0);
  useEffect(() => {
    const fn = () => setN((n) => n + 1);
    listeners.add(fn);
    fn();
    return () => void listeners.delete(fn);
  }, []);
  return waiting !== null;
}
