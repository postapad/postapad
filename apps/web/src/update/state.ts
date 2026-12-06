// Update state shared by the menubar badge, the dialog and the Help command. The service worker side lives in
// check.ts; this file is only the store.
import { useEffect, useState } from "preact/hooks";
import type { ReleaseNote } from "./notes";

export type UpdatePhase =
  | "idle" // nothing known yet
  | "checking"
  | "available" // a new release is installed and waiting
  | "current" // checked, nothing newer
  | "applying" // flushing, then switching workers and reloading
  | "unsupported" // no service worker (dev server, private mode); desktop: updates off in this build
  | "error"; // desktop: the check failed (offline, GitHub unreachable or an unexpected answer)

/** Who provides updates: the service worker (browser) or the desktop shell (installer from GitHub Releases). */
export type UpdateMode = "pwa" | "desktop";

export interface UpdateState {
  phase: UpdatePhase;
  /** Running version, from the index.html meta tag ("" when unknown). */
  current: string;
  /** Version of the waiting release ("" when its info could not be read). */
  next: string;
  /** Notes of the versions in between, newest first. */
  notes: ReleaseNote[];
  /** Release notes of the running version (empty when unknown), shown while there is nothing newer. */
  currentNotes: ReleaseNote[];
  dialogOpen: boolean;
  mode: UpdateMode;
  /** Desktop: plain-text notes of the offered release (shown as text, never as HTML). */
  desktopNotes: string;
}

let state: UpdateState = {
  phase: "idle",
  current: "",
  next: "",
  notes: [],
  currentNotes: [],
  dialogOpen: false,
  mode: "pwa",
  desktopNotes: "",
};
const listeners = new Set<() => void>();

export const getUpdateState = (): UpdateState => state;

export function setUpdateState(patch: Partial<UpdateState>): void {
  state = { ...state, ...patch };
  listeners.forEach((fn) => fn());
}

export function useUpdateState(): UpdateState {
  const [, setN] = useState(0);
  useEffect(() => {
    const fn = () => setN((n) => n + 1);
    listeners.add(fn);
    fn(); // a change may have landed between the render and this subscription
    return () => void listeners.delete(fn);
  }, []);
  return state;
}

/** What the dialog's buttons do; the service worker's flow unless the desktop app replaces it. */
export interface UpdateActions {
  check(): Promise<void>;
  /** "Reload now" (browser) or "Download installer" (desktop). */
  apply(): Promise<void>;
}

let actions: UpdateActions | null = null;

export function setUpdateActions(a: UpdateActions): void {
  actions = a;
}

export const getUpdateActions = (): UpdateActions | null => actions;
