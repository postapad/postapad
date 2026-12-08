// Small UI state for the import flow (status line and conflict dialog), shared by commands and the host.
import { useEffect, useState } from "preact/hooks";
import type { ConflictChoice, ImportSummary } from "./actions";
import type { ImportPreview, InteropReport } from "./interop";
import type { ImporterInfo } from "../plugins/loader";
import type { ImportChoice } from "./sourceFiles";

export interface IoState {
  /** Last import result; cleared by the user. */
  summary: ImportSummary | null;
  /** Names waiting for a keep-both / skip decision. */
  conflict: { names: string[]; resolve: (c: ConflictChoice) => void } | null;
  /** Import in progress: files handled / total. */
  progress: { done: number; total: number; notes?: boolean } | null;
  /** Last export/import failure. */
  error: string | null;
  /** Converted notes waiting for the user to confirm (other apps' formats). */
  preview: ImportPreview | null;
  /** Result of the last import from, or export to, another app. */
  report: InteropReport | null;
  /** A plugin exporter waiting for the user to choose which notes it may receive (`null` = cancelled). */
  exportChoice: {
    exporter: string;
    plugin: string;
    notes: { id: string; title: string; group: string }[];
    /** Ids preselected (the open note). */
    selected: string[];
    resolve: (ids: string[] | null) => void;
  } | null;
}

let state: IoState = {
  summary: null,
  conflict: null,
  progress: null,
  error: null,
  preview: null,
  report: null,
  exportChoice: null,
};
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

let pickInterop: ((choice: ImportChoice) => void) | null = null;
export const registerInteropPicker = (fn: ((choice: ImportChoice) => void) | null): void =>
  void (pickInterop = fn);
export const openInteropPicker = (choice: ImportChoice): void => pickInterop?.(choice);

let pickPlugin: ((info: ImporterInfo) => void) | null = null;
export const registerPluginPicker = (fn: ((info: ImporterInfo) => void) | null): void =>
  void (pickPlugin = fn);
export const openPluginImportPicker = (info: ImporterInfo): void => pickPlugin?.(info);
