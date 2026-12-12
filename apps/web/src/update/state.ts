// Update state shared by the menubar badge, the dialog and the Help command. The service worker side lives in
// check.ts; this file is only the store.
import type { WebLayerState } from "@postapad/core";
import { useEffect, useState } from "preact/hooks";
import type { ReleaseNote } from "./notes";

/** How often the page asks the server for a new release while it is visible. */
export const CHECK_EVERY_MS = 60 * 60 * 1000;

export type UpdatePhase =
  | "idle" // nothing known yet
  | "checking"
  | "available" // a new release was found; nothing of it is downloaded until the user presses Download
  | "downloading" // the user pressed Download: the waiting worker fetches the new release's files
  | "ready" // the new release is downloaded and waits for "Reload now"
  | "current" // checked, nothing newer
  | "applying" // flushing, then switching workers and reloading
  | "unsupported" // no service worker (dev server, private mode); desktop: updates off in this build
  | "error"; // desktop shell: the check failed (offline, GitHub unreachable or an unexpected answer)

/** Identity of one release as the dialog shows it: commit, commit time and total size (empty/null when unknown). */
export interface ReleaseMeta {
  commit: string;
  built: string;
  size: number | null;
}

export const NO_META: ReleaseMeta = { commit: "", built: "", size: null };

/** Desktop shell (installer) update, shown as a second section of the dialog. Absent in the browser. */
export interface ShellUpdate {
  phase: UpdatePhase;
  current: string;
  next: string;
  /** Plain-text notes of the offered release (shown as text, never as HTML). */
  notes: string;
  /** Why the check failed, when the shell said ("rate-limited" has its own message); "" otherwise. */
  error?: string;
  /** Rate limit only: when GitHub lifts it (ms since the epoch), when known. */
  resetAt?: number;
}

export interface UpdateState {
  /** Web layer (service worker) update. */
  phase: UpdatePhase;
  /** Running version, from the index.html meta tag ("" when unknown). */
  current: string;
  /** Version of the waiting release ("" when its info could not be read). */
  next: string;
  /** Notes of the versions in between, newest first. */
  notes: ReleaseNote[];
  currentMeta: ReleaseMeta;
  nextMeta: ReleaseMeta;
  /** npm packages of the running / offered release; null when unknown (older release, no worker). Display only. */
  currentPackages: string[] | null;
  nextPackages: string[] | null;
  /** Download progress in percent while downloading, null while it is not known yet. */
  progress: number | null;
  /** The last download stopped (offline, a file failed); Download starts it again where it stopped. */
  downloadFailed: boolean;
  /** Time of the last completed check (ms since epoch), null before the first one. */
  lastChecked: number | null;
  dialogOpen: boolean;
  /** Set only in the desktop app. */
  shell: ShellUpdate | null;
  /** Desktop app whose shell updates its web layer itself: the last state it reported (absent on old shells). */
  webLayer?: WebLayerState | null;
  /** `from>to` of the roll-back notice the user already dismissed. */
  rollbackSeen?: string;
}

let state: UpdateState = {
  phase: "idle",
  current: "",
  next: "",
  notes: [],
  currentMeta: NO_META,
  nextMeta: NO_META,
  currentPackages: null,
  nextPackages: null,
  progress: null,
  downloadFailed: false,
  lastChecked: null,
  dialogOpen: false,
  shell: null,
  webLayer: null,
  rollbackSeen: "",
};
const listeners = new Set<() => void>();

export const getUpdateState = (): UpdateState => state;

/** A newer web release is known (found, downloading, downloaded or being applied): the menubar shows the button. */
export function hasWebUpdate(phase: UpdatePhase): boolean {
  return (
    phase === "available" || phase === "downloading" || phase === "ready" || phase === "applying"
  );
}

export function setUpdateState(patch: Partial<UpdateState>): void {
  state = { ...state, ...patch };
  listeners.forEach((fn) => fn());
}

/** Updates the desktop shell section; no-op in the browser. */
export function setShellState(patch: Partial<ShellUpdate>): void {
  if (!state.shell) return;
  state = { ...state, shell: { ...state.shell, ...patch } };
  listeners.forEach((fn) => fn());
}

/** Calls `fn` after every change; returns the unsubscribe. */
export function subscribeUpdateState(fn: () => void): () => void {
  listeners.add(fn);
  return () => void listeners.delete(fn);
}

export function useUpdateState(): UpdateState {
  const [, setN] = useState(0);
  useEffect(() => {
    const fn = () => setN((n) => n + 1);
    const off = subscribeUpdateState(fn);
    fn(); // a change may have landed between the render and this subscription
    return off;
  }, []);
  return state;
}

/** What the shell section's buttons do (desktop only). */
export interface UpdateActions {
  check(): Promise<void>;
  /** "Download installer": opens the Release page. */
  apply(): Promise<void>;
  /** Web layer of the desktop app (shells with `webLayer` only). */
  web?: {
    download(): Promise<void>;
    cancel(): Promise<void>;
    reload(): Promise<void>;
    reloadAnyway(): Promise<void>;
  };
}

let actions: UpdateActions | null = null;

export function setUpdateActions(a: UpdateActions): void {
  actions = a;
}

export const getUpdateActions = (): UpdateActions | null => actions;

/** The user pressed OK on the roll-back notice: it is not shown again for this pair of versions. */
export function dismissRollback(): void {
  const w = state.webLayer;
  if (!w?.rolledBack) return;
  rememberRollbackDismissed(w.rolledBack.from);
  setUpdateState({ rollbackSeen: `${w.rolledBack.from}>${w.rolledBack.to}` });
}

const ROLLBACK_DISMISSED_PREFIX = "postapad:update-rollback-dismissed:";

/** Remembers for this browser session (all windows of it, until the tab or app closes) that the notice about the
 * rolled-back layer `from` was dismissed. Storage may be blocked: then it is only remembered in page memory. */
export function rememberRollbackDismissed(from: string): void {
  try {
    sessionStorage.setItem(ROLLBACK_DISMISSED_PREFIX + from, "1");
  } catch {
    /* blocked storage: the in-memory flag still applies */
  }
}

export function isRollbackDismissed(from: string): boolean {
  try {
    return sessionStorage.getItem(ROLLBACK_DISMISSED_PREFIX + from) === "1";
  } catch {
    return false;
  }
}
