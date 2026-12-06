// Page side of user-controlled updates. The service worker installs a new release and then waits; nothing is
// swapped until the user accepts in the dialog. Release info comes from the waiting worker's own cache (same
// origin, no network request). Version/commit never live in bundled JS: the running version is read from the
// index.html meta tag.
import { maybe } from "../optional-env";
import { compareVersions, notesBetween, parseReleaseInfo, parseVersion } from "./notes";
import { getUpdateActions, getUpdateState, setUpdateState, type ReleaseMeta } from "./state";

const MSG = "postapad:sw";
/** How often the page asks the server for a new release while it is visible. */
export const CHECK_EVERY_MS = 60 * 60 * 1000;
const RELOAD_WAIT_MS = 4000;
const INSTALL_WAIT_MS = 60_000;
/** A flush that hangs must not block the update: unwritten text is also in the synchronous pending copy. */
const FLUSH_WAIT_MS = 10_000;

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

/** Commit and commit time of the running page (index.html meta tags); size is filled in from the worker's release. */
export function readCurrentMeta(doc: Document = document): ReleaseMeta {
  const meta = (name: string) =>
    doc.querySelector(`meta[name="${name}"]`)?.getAttribute("content") ?? "";
  const commit = meta("postapad-commit");
  return {
    commit: /^[0-9a-f]{7,64}$/i.test(commit) ? commit : "",
    built: meta("postapad-built"),
    size: getUpdateState().currentMeta.size,
  };
}

/** Path of this page's entry script: tells a worker whether the page already runs its release. */
function pageEntry(doc: Document = document): string {
  const src = doc.querySelector<HTMLScriptElement>('script[type="module"][src]')?.src;
  try {
    return src ? new URL(src).pathname : "";
  } catch {
    return "";
  }
}

function askRelease(worker: ServiceWorker): Promise<unknown> {
  return new Promise((resolve) => {
    const ch = new MessageChannel();
    const timer = setTimeout(() => resolve(null), 5000);
    ch.port1.onmessage = (e) => {
      clearTimeout(timer);
      resolve(e.data);
    };
    worker.postMessage({ type: MSG, request: "release", page: pageEntry() }, [ch.port2]);
  });
}

/** True when the page already runs the release of the worker that sent `raw` (same version and entry script). */
function runsRelease(raw: unknown, current: string): boolean {
  const info = parseReleaseInfo(raw);
  const includesPage = (raw as { includesPage?: unknown } | null)?.includesPage === true;
  return !!info && includesPage && current !== "" && info.version === current;
}

function offer(raw: unknown, current: string): void {
  const info = parseReleaseInfo(raw);
  // A worker release older than the running page (a deploy landed in between) is not offered.
  if (info && current && compareVersions(info.version, current) < 0) return;
  setUpdateState({
    phase: getUpdateState().phase === "applying" ? "applying" : "available",
    current,
    next: info?.version ?? "",
    notes: info ? notesBetween(info.notes, current, info.version) : [],
    nextMeta: { commit: info?.commit ?? "", built: info?.built ?? "", size: info?.size ?? null },
  });
}

async function onWaiting(worker: ServiceWorker): Promise<void> {
  const current = readCurrentVersion();
  const raw = await askRelease(worker);
  if (runsRelease(raw, current)) {
    // The page already runs the waiting release (it was reloaded while the worker waited, so the network gave it
    // the new index.html): let the worker take over, nothing to offer and nothing to reload. Windows still on the
    // previous release keep their files (the worker keeps the old cache while they are open).
    worker.postMessage({ type: MSG, request: "skip-waiting" });
    return;
  }
  offer(raw, current);
}

/**
 * The controlling worker changed without this page asking (another window applied the update, or the first install
 * claimed the page). If the page now runs an older release than its worker, offer "Reload now".
 */
async function onControllerChange(): Promise<void> {
  const ctl = navigator.serviceWorker.controller;
  const phase = getUpdateState().phase;
  if (!ctl || phase === "applying" || phase === "available") return;
  const current = readCurrentVersion();
  const raw = await askRelease(ctl);
  if (raw === null || runsRelease(raw, current)) return;
  offer(raw, current);
}

function watchInstalling(worker: ServiceWorker | null): Promise<void> {
  return new Promise((resolve) => {
    if (!worker) {
      resolve();
      return;
    }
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
  setUpdateState({
    current: readCurrentVersion(),
    currentMeta: readCurrentMeta(),
    lastChecked: Date.now(), // the browser checks the worker script when the page registers it
  });
  if (reg.waiting && navigator.serviceWorker.controller) void onWaiting(reg.waiting);
  if (reg.installing) void watchInstalling(reg.installing);
  reg.addEventListener("updatefound", () => void watchInstalling(reg.installing));
  navigator.serviceWorker.addEventListener("controllerchange", () => void onControllerChange());
  let last = Date.now();
  const again = () => {
    last = Date.now();
    setUpdateState({ lastChecked: last });
    void reg.update().catch(() => undefined); // offline or server unreachable: try again later
  };
  setInterval(again, CHECK_EVERY_MS);
  document.addEventListener("visibilitychange", () => {
    if (document.visibilityState === "visible" && Date.now() - last > CHECK_EVERY_MS) again();
  });
}

/** Reads the size of the running release from the active worker's release.json (same origin, no network). */
export async function loadCurrentRelease(): Promise<void> {
  const ctl = maybe(navigator).serviceWorker?.controller;
  const current = readCurrentVersion();
  if (!ctl || !current) return;
  const info = parseReleaseInfo(await askRelease(ctl));
  if (!info || compareVersions(info.version, current) !== 0) return;
  const meta = readCurrentMeta();
  setUpdateState({
    currentMeta: {
      commit: meta.commit || info.commit || "",
      built: meta.built || info.built || "",
      size: info.size ?? null,
    },
  });
}

/** The dialog's Check button: the web layer, plus the desktop installer when running in the desktop app. */
export async function checkAll(): Promise<void> {
  await Promise.all([checkForUpdates(), getUpdateActions()?.check()]);
}

/** Help > Check for updates: asks the server now and opens the dialog with the answer. */
export async function checkForUpdates(): Promise<void> {
  const s = getUpdateState();
  if (s.phase === "available" || s.phase === "applying") {
    setUpdateState({ dialogOpen: true });
    return;
  }
  setUpdateState({ current: readCurrentVersion(), currentMeta: readCurrentMeta() });
  void loadCurrentRelease();
  const reg = registration;
  if (!reg) {
    setUpdateState({ phase: "unsupported", current: readCurrentVersion(), dialogOpen: true });
    return;
  }
  setUpdateState({ phase: "checking", dialogOpen: true });
  try {
    await reg.update();
    if (reg.installing && getUpdateState().phase === "checking")
      setUpdateState({ phase: "downloading" });
    await watchInstalling(reg.installing);
  } catch {
    /* offline: reported as "up to date as far as known" below */
  }
  const phase = getUpdateState().phase;
  setUpdateState({
    lastChecked: Date.now(),
    ...(phase === "checking" || phase === "downloading" ? { phase: "current" as const } : {}),
  });
}

/**
 * "Reload now": flush pending saves, activate the waiting worker, reload once the new worker controls the page.
 * When another window already switched workers, there is nothing waiting: flush and reload onto the new release.
 */
export async function applyUpdate(): Promise<void> {
  const s = getUpdateState();
  const waiting = registration?.waiting ?? null;
  if (s.phase === "applying" || (!waiting && s.phase !== "available")) return;
  setUpdateState({ phase: "applying" });
  await flushAll();
  if (waiting) {
    const switched = new Promise<void>((resolve) => {
      navigator.serviceWorker.addEventListener("controllerchange", () => resolve(), { once: true });
      setTimeout(resolve, RELOAD_WAIT_MS);
    });
    waiting.postMessage({ type: MSG, request: "skip-waiting" });
    await switched;
  }
  location.reload();
}

/** Runs every registered flush; one that fails or hangs does not hold up the others or the reload. */
export function flushAll(): Promise<void> {
  const capped = [...flushers].map((f) =>
    Promise.race([
      f().catch(() => undefined),
      new Promise<void>((resolve) => setTimeout(resolve, FLUSH_WAIT_MS)),
    ]),
  );
  return Promise.all(capped).then(() => undefined);
}

/**
 * Reload button of the "could not start" message. A newer release that waits (for example a fix of the one that
 * failed) takes over first, so the reload starts it. The registration is looked up again: the start may have failed
 * before the offline layer registered.
 */
export async function reloadAfterFailedStart(): Promise<void> {
  try {
    const reg =
      registration ??
      (await maybe(navigator).serviceWorker?.getRegistration(import.meta.env.BASE_URL));
    const waiting = reg?.waiting;
    if (waiting) {
      const switched = new Promise<void>((resolve) => {
        navigator.serviceWorker.addEventListener("controllerchange", () => resolve(), {
          once: true,
        });
        setTimeout(resolve, RELOAD_WAIT_MS);
      });
      waiting.postMessage({ type: MSG, request: "skip-waiting" });
      await switched;
    }
  } catch {
    /* no worker: a plain reload */
  }
  location.reload();
}

export function closeUpdateDialog(): void {
  setUpdateState({ dialogOpen: false });
}

export function openUpdateDialog(): void {
  setUpdateState({ dialogOpen: true });
  void loadCurrentRelease();
}
