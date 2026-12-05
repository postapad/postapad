// Small UI state for the import flow (status line and conflict dialog), shared by commands and the host.
import { useEffect, useState } from "preact/hooks";
import type { ConflictChoice, ImportSummary } from "./actions";

export interface IoState {
  /** Last import result; cleared by the user. */
  summary: ImportSummary | null;
  /** Names waiting for a keep-both / skip decision. */
  conflict: { names: string[]; resolve: (c: ConflictChoice) => void } | null;
  /** Import in progress: files handled / total. */
  progress: { done: number; total: number } | null;
  /** Last export/import failure. */
  error: string | null;
}

let state: IoState = { summary: null, conflict: null, progress: null, error: null };
const listeners = new Set<() => void>();

export function setIoState(patch: Partial<IoState>): void {
  state = { ...state, ...patch };
  listeners.forEach((fn) => fn());
}
export const getIoState = (): IoState => state;

export function useIoState(): IoState {
  const [, setN] = useState(0);
  useEffect(() => {
    const fn = () => setN((n) => n + 1);
    listeners.add(fn);
    fn(); // an update may have landed between the render and this subscription
    return () => void listeners.delete(fn);
  }, []);
  return state;
}

let pickFiles: (() => void) | null = null;
export const registerPicker = (fn: (() => void) | null): void => void (pickFiles = fn);
export const openFilePicker = (): void => pickFiles?.();
