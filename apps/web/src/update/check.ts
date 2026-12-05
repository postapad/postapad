// Page side of user-controlled updates. The service worker installs a new release and then waits; nothing is
// swapped until the user accepts in the dialog. Release info comes from the waiting worker's own cache (same
// origin, no network request). Version/commit never live in bundled JS: the running version is read from the
// index.html meta tag.
import { notesBetween, parseReleaseInfo, parseVersion } from "./notes";
import { getUpdateState, setUpdateState } from "./state";

const MSG = "postapad:sw";
const CHECK_EVERY_MS = 60 * 60 * 1000;
const RELOAD_WAIT_MS = 4000;
const INSTALL_WAIT_MS = 60_000;

let registration: ServiceWorkerRegistration | null = null;
const flushers = new Set<() => Promise<void>>();

/** Features with unsaved state register a flush here; "Reload now" awaits all of them before switching. */
export function registerBeforeReload(flush: () => Promise<void>): () => void {
  flushers.add(flush);
  return () => void flushers.delete(flush);
}

/** The version of the running page (index.html meta), "" in the dev server. */
export function readCurrentVersion(doc: Document = document): string {
  const v = doc.querySelector('meta[name="postapad-version"]')?.getAttribute("content") ?? "";
  return parseVersion(v) ? v : "";
}

function askRelease(worker: ServiceWorker): Promise<unknown> {
  return new Promise((resolve) => {
    const ch = new MessageChannel();
    const timer = setTimeout(() => resolve(null), 5000);
    ch.port1.onmessage = (e) => {
      clearTimeout(timer);
      resolve(e.data);
    };
    worker.postMessage({ type: MSG, request: "release" }, [ch.port2]);
  });
}

async function onWaiting(worker: ServiceWorker): Promise<void> {
  const current = readCurrentVersion();
  const info = parseReleaseInfo(await askRelease(worker));
  setUpdateState({
    phase: getUpdateState().phase === "applying" ? "applying" : "available",
    current,
    next: info?.version ?? "",
    notes: info ? notesBetween(info.notes, current, info.version) : [],
  });
}

function watchInstalling(worker: ServiceWorker | null): Promise<void> {
  return new Promise((resolve) => {
    if (!worker) return resolve();
    const done = () => {
      if (worker.state === "installed" || worker.state === "activated") {
        // A worker that installs while another one controls the page is an update; the first install is not.
        if (navigator.serviceWorker.controller) void onWaiting(worker);
        resolve();
      } else if (worker.state === "redundant") resolve();
    };
    worker.addEventListener("statechange", done);
    setTimeout(resolve, INSTALL_WAIT_MS);
    done();
  });
}

/** Starts watching the registration made by the offline layer: waiting worker, new installs, periodic checks. */
export function watchUpdates(reg: ServiceWorkerRegistration): void {
  registration = reg;
  setUpdateState({ current: readCurrentVersion() });
  if (reg.waiting && navigator.serviceWorker.controller) void onWaiting(reg.waiting);
  reg.addEventListener("updatefound", () => void watchInstalling(reg.installing));
  let last = Date.now();
  const again = () => {
    last = Date.now();
    void reg.update().catch(() => undefined); // offline or server unreachable: try again later
  };
  setInterval(again, CHECK_EVERY_MS);
  document.addEventListener("visibilitychange", () => {
    if (document.visibilityState === "visible" && Date.now() - last > CHECK_EVERY_MS) again();
  });
}

/** Help > Check for updates: asks the server now and opens the dialog with the answer. */
export async function checkForUpdates(): Promise<void> {
  const s = getUpdateState();
  if (s.phase === "available" || s.phase === "applying") {
    setUpdateState({ dialogOpen: true });
    return;
  }
  const reg = registration;
  if (!reg) {
    setUpdateState({ phase: "unsupported", current: readCurrentVersion(), dialogOpen: true });
    return;
  }
  setUpdateState({ phase: "checking", dialogOpen: true });
  try {
    await reg.update();
    await watchInstalling(reg.installing);
  } catch {
    /* offline: reported as "up to date as far as known" below */
  }
  if (getUpdateState().phase === "checking") setUpdateState({ phase: "current" });
}

/** "Reload now": flush pending saves, activate the waiting worker, reload once the new worker controls the page. */
export async function applyUpdate(): Promise<void> {
  const waiting = registration?.waiting;
  if (!waiting || getUpdateState().phase === "applying") return;
  setUpdateState({ phase: "applying" });
  await Promise.all([...flushers].map((f) => f().catch(() => undefined)));
  const switched = new Promise<void>((resolve) => {
    navigator.serviceWorker.addEventListener("controllerchange", () => resolve(), { once: true });
    setTimeout(resolve, RELOAD_WAIT_MS);
  });
  waiting.postMessage({ type: MSG, request: "skip-waiting" });
  await switched;
  location.reload();
}

export function closeUpdateDialog(): void {
  setUpdateState({ dialogOpen: false });
}

export function openUpdateDialog(): void {
  setUpdateState({ dialogOpen: true });
}
