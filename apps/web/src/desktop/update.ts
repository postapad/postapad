// Installer updates of the desktop app, shown in the same update dialog as the browser's. The shell asks GitHub
// Releases only when called: Help > Check for updates, or once per window session at start when the user turned
// on "Check for updates on start" (off by default). "Download installer" opens the Release page in the browser.
import type { UpdateState as ShellUpdateState } from "@postapad/core";
import type { DesktopApi } from "../platform";
import { getUpdateState, setUpdateActions, setUpdateState } from "../update/state";

/** Session flag: a window reload (vault switch) does not repeat the start-up check. */
export const START_CHECKED_KEY = "postapad:update-start-checked";

/** Maps the shell's state into the dialog's store. Unknown or malformed states are ignored. */
export function applyShellState(raw: unknown): void {
  if (typeof raw !== "object" || raw === null) return;
  const s = raw as { state?: unknown; version?: unknown; notes?: unknown };
  switch (s.state as ShellUpdateState["state"]) {
    case "checking":
      setUpdateState({ phase: "checking" });
      return;
    case "disabled":
      setUpdateState({ phase: "unsupported", next: "", desktopNotes: "" });
      return;
    case "none":
      setUpdateState({ phase: "current", next: "", desktopNotes: "" });
      return;
    case "available":
      if (typeof s.version !== "string") return;
      setUpdateState({
        phase: "available",
        next: s.version,
        desktopNotes: typeof s.notes === "string" ? s.notes : "",
      });
      return;
    case "error":
      setUpdateState({ phase: "error", next: "", desktopNotes: "" });
      return;
    default:
      return; // idle, and states this version does not use (no in-app download)
  }
}

function sessionStore(): Storage | null {
  try {
    return globalThis.sessionStorage;
  } catch {
    return null;
  }
}

/** Takes over the update dialog for the desktop app. Returns the unsubscribe of the state listener. */
export function startDesktopUpdates(
  api: DesktopApi,
  opts: { checkOnStart: boolean; session?: Storage | null },
): () => void {
  setUpdateState({ mode: "desktop", phase: "idle", next: "", notes: [], desktopNotes: "" });
  void api.info().then(
    (info) => {
      setUpdateState({ current: info.shell });
    },
    () => undefined,
  );
  const off = api.update.onState(applyShellState);

  const ask = async (): Promise<void> => {
    try {
      await api.update.check();
    } catch {
      setUpdateState({ phase: "error" });
    }
  };
  setUpdateActions({
    check: async () => {
      setUpdateState({ dialogOpen: true });
      const phase = getUpdateState().phase;
      if (phase === "available" || phase === "checking") return;
      setUpdateState({ phase: "checking" });
      await ask();
    },
    apply: async () => {
      try {
        await api.update.download();
      } catch {
        setUpdateState({ phase: "error" });
      }
    },
  });

  if (opts.checkOnStart) {
    const store = opts.session === undefined ? sessionStore() : opts.session;
    let done = false;
    try {
      done = store?.getItem(START_CHECKED_KEY) === "1";
      store?.setItem(START_CHECKED_KEY, "1");
    } catch {
      /* storage unavailable: check anyway */
    }
    if (!done) void ask();
  }
  return off;
}
