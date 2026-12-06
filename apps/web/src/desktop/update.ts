// Installer updates of the desktop app, shown as the second section of the update dialog. The shell asks GitHub
// Releases only when called: Help > Check for updates, or once per window session at start when the user turned
// on "Check for updates on start" (off by default). "Download installer" opens the Release page in the browser.
// The web layer of the desktop app is updated only by the installer, so the web section just shows what runs.
import type { UpdateState as ShellUpdateState } from "@postapad/core";
import { networkFetch } from "../net/network";
import type { DesktopApi } from "../platform";
import { readCurrentMeta, readCurrentVersion } from "../update/check";
import { parseReleaseInfo } from "../update/notes";
import { getUpdateState, setShellState, setUpdateActions, setUpdateState } from "../update/state";

/** Session flag: a window reload (vault switch) does not repeat the start-up check. */
export const START_CHECKED_KEY = "postapad:update-start-checked";

/** Maps the shell's state into the dialog's store. Unknown or malformed states are ignored. */
export function applyShellState(raw: unknown): void {
  if (typeof raw !== "object" || raw === null) return;
  const s = raw as { state?: unknown; version?: unknown; notes?: unknown };
  switch (s.state as ShellUpdateState["state"]) {
    case "checking":
      setShellState({ phase: "checking" });
      return;
    case "disabled":
      setShellState({ phase: "unsupported", next: "", notes: "" });
      return;
    case "none":
      setShellState({ phase: "current", next: "", notes: "" });
      setUpdateState({ lastChecked: Date.now() }); // only answers from the server move "Last checked"
      return;
    case "available":
      if (typeof s.version !== "string") return;
      setShellState({
        phase: "available",
        next: s.version,
        notes: typeof s.notes === "string" ? s.notes : "",
      });
      setUpdateState({ lastChecked: Date.now() });
      return;
    case "error":
      setShellState({ phase: "error", next: "", notes: "" });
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

/**
 * Version, commit, commit time and size of the web layer the app runs. The size comes from the release.json shipped
 * next to index.html (a local app:// file, no network); it is used only when it describes this same build.
 */
export async function loadDesktopRelease(
  doc: Document | undefined = (globalThis as { document?: Document }).document,
  load: () => Promise<unknown> = () =>
    networkFetch(new URL("release.json", doc?.baseURI)).then((r) => {
      if (!r.ok) throw new Error(String(r.status));
      return r.json();
    }),
): Promise<void> {
  if (!doc) return; // unit tests under Node
  const current = readCurrentVersion(doc);
  const meta = readCurrentMeta(doc);
  setUpdateState({ current, currentMeta: meta });
  let info;
  try {
    info = parseReleaseInfo(await load());
  } catch {
    return; // size stays unknown ("—")
  }
  if (!info || !current || info.version !== current) return;
  if (meta.commit && info.commit && meta.commit !== info.commit) return;
  setUpdateState({
    currentMeta: {
      commit: meta.commit || info.commit || "",
      built: meta.built || info.built || "",
      size: info.size ?? null,
    },
  });
}

/** Takes over the update dialog for the desktop app. Returns the unsubscribe of the state listener. */
export function startDesktopUpdates(
  api: DesktopApi,
  opts: { checkOnStart: boolean; session?: Storage | null },
): () => void {
  setUpdateState({ shell: { phase: "idle", current: "", next: "", notes: "" } });
  void loadDesktopRelease();
  void api.info().then(
    (info) => {
      setShellState({ current: info.shell });
    },
    () => undefined,
  );
  const off = api.update.onState(applyShellState);

  const ask = async (): Promise<void> => {
    try {
      await api.update.check();
    } catch {
      setShellState({ phase: "error" });
    }
  };
  setUpdateActions({
    check: async () => {
      setUpdateState({ dialogOpen: true });
      const phase = getUpdateState().shell?.phase;
      if (phase === "available" || phase === "checking") return;
      setShellState({ phase: "checking" });
      await ask();
    },
    apply: async () => {
      try {
        await api.update.download();
      } catch {
        setShellState({ phase: "error" });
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
