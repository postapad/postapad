// Installer updates of the desktop app, shown as the second section of the update dialog. The shell asks GitHub
// Releases only when called: Help > Check for updates, or once per window session at start when the user turned
// on "Check for updates on start" (off by default). "Download installer" opens the Release page in the browser.
// The web layer (app content) has its own section, driven by the shell's signed web-layer updater when it has one.
import type { UpdateState as ShellUpdateState, WebLayerState } from "@postapad/core";
import { networkFetch } from "../net/network";
import type { DesktopApi } from "../platform";
import { flushAllStrict, readCurrentMeta, readCurrentVersion } from "../update/check";
import { parseReleaseInfo } from "../update/notes";
import {
  getUpdateActions,
  getUpdateState,
  setShellState,
  setUpdateActions,
  setUpdateState,
} from "../update/state";

/** Session flag: a window reload (vault switch) does not repeat the start-up check. */
export const START_CHECKED_KEY = "postapad:update-start-checked";

/** Maps the shell's state into the dialog's store. Unknown or malformed states are ignored. */
export function applyShellState(raw: unknown): void {
  if (typeof raw !== "object" || raw === null) return;
  const s = raw as {
    state?: unknown;
    version?: unknown;
    notes?: unknown;
    message?: unknown;
    resetAt?: unknown;
  };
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
      setShellState({
        phase: "error",
        next: "",
        notes: "",
        error: s.message === "rate-limited" ? "rate-limited" : "",
        ...(typeof s.resetAt === "number" && Number.isFinite(s.resetAt)
          ? { resetAt: s.resetAt }
          : { resetAt: undefined }),
      });
      return;
    default:
      return; // idle, and states this version does not use (no in-app download)
  }
}

const WEB_STATES = new Set([
  "idle",
  "disabled",
  "checking",
  "none",
  "available",
  "needs-shell",
  "downloading",
  "ready",
  "applying",
  "error",
]);

/** Accepts a web-layer state from the shell only when it has the fields the dialog reads; anything else is ignored. */
export function parseWebState(raw: unknown): WebLayerState | null {
  if (typeof raw !== "object" || raw === null) return null;
  const s = raw as Record<string, unknown>;
  const running = s.running as Record<string, unknown> | null | undefined;
  if (typeof s.state !== "string" || !WEB_STATES.has(s.state)) return null;
  if (!running || typeof running !== "object" || typeof running.version !== "string") return null;
  const num = (k: string) => typeof s[k] === "number";
  const str = (k: string) => typeof s[k] === "string";
  switch (s.state) {
    case "available":
      if (!str("version") || !Array.isArray(s.notes)) return null;
      if (!num("downloadBytes") || !num("downloadFiles") || !num("totalBytes")) return null;
      break;
    case "needs-shell":
    case "ready":
      if (!str("version")) return null;
      break;
    case "downloading":
      if (!str("version") || !num("doneBytes") || !num("totalBytes")) return null;
      break;
    case "applying":
      if (!str("version") || !num("waiting")) return null;
      break;
    case "error":
      if (!str("code")) return null;
      break;
  }
  return raw as WebLayerState;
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
  const offShell = api.update.onState(applyShellState);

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

  const offWeb = startWebLayer(api); // after the actions exist: it adds its buttons to them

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
  return () => {
    offShell();
    offWeb();
  };
}

/** Shows the shell's web-layer state in the dialog and wires its buttons. No-op on a shell without `webLayer`. */
function startWebLayer(api: DesktopApi): () => void {
  const layer = api.webLayer;
  if (!layer) return () => undefined;
  const apply = (raw: unknown): void => {
    const w = parseWebState(raw);
    if (!w) return;
    setUpdateState({ webLayer: w });
    if (w.state === "none" || w.state === "available") setUpdateState({ lastChecked: Date.now() });
  };
  void layer.state().then(apply, () => undefined);
  const off = layer.onState(apply);
  const call = (fn: () => Promise<void>) => async (): Promise<void> => {
    try {
      await fn();
    } catch {
      /* the shell answers with an error state of its own */
    }
  };
  const actions = getUpdateActions();
  if (actions)
    setUpdateActions({
      ...actions,
      web: {
        download: call(() => layer.download()),
        cancel: call(() => layer.cancel()),
        reload: call(() => layer.apply()),
        reloadAnyway: call(() => layer.applyAnyway()),
      },
    });
  return off;
}

/**
 * Answers the shell's request to save before a layer switch: flush every registered writer, then say so. The answer
 * goes only after every writer finished successfully, with no time limit; a failed save sends no answer, so this
 * window keeps the switch waiting and the user decides with "Reload anyway". A page that has not registered writers
 * yet answers at once. Register once per window, before the app starts.
 */
export function listenForPrepare(api: DesktopApi): () => void {
  const layer = api.webLayer;
  if (!layer) return () => undefined;
  return layer.onPrepare((token) => {
    void flushAllStrict().then(
      () => layer.prepared(token),
      () => undefined,
    );
  });
}

let bootedSent = false;

/**
 * Tells the shell the app shell is on screen (before any vault data), so a new layer counts as started. The shell
 * credits the layer that served this page's navigation; the id sent here is only for its log.
 */
export function reportBooted(api: DesktopApi | null | undefined): void {
  const layer = api?.webLayer;
  if (!layer || bootedSent) return;
  bootedSent = true;
  void layer.state().then(
    (s) => layer.booted(s.running.id),
    () => undefined,
  );
}

/** The app could not start: tells the shell at once so it can go back to the previous layer. */
export function reportBootFailed(api: DesktopApi | null | undefined): void {
  const layer = api?.webLayer;
  if (!layer) return;
  void layer.state().then(
    (s) => layer.bootFailed(s.running.id),
    () => undefined,
  );
}
