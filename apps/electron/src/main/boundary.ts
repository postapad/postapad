// The boundary between the IPC layer and the storage sidecar: vault choice and the recent list live here (paths
// never leave main), and one `SidecarHost` per open vault serves the windows. No Electron import: the native
// parts (dialogs, Explorer, window reload) come in through `BoundaryPorts`, which keeps this unit-testable.
import { existsSync, readFileSync } from "node:fs";
import { basename, join } from "node:path";
import type { BackendRequest, BackendSession, VaultRef } from "@postapad/core";
import type { Logger } from "./log";
import { SidecarHost, StartError, type FatalReason, type HostOptions } from "./sidecar/host";
import {
  checkChosenFolderResolved,
  isInside,
  type FolderProblem,
  type ForbiddenContext,
} from "./vault/folder-check";
import { folderPrompt, type FolderPrompt, type PromptLang } from "./vault/folder-prompt";
import { isPlainKnownVault, readFolderState } from "./vault/folder-state";
import { VaultStore, forgetEntry, newVaultId, touchEntry, type VaultEntry } from "./vault/store";

export interface BackendBoundary {
  /** Opens (or re-opens) a window's connection. */
  open(windowId: number): Promise<BackendSession>;
  /** Forwards an already shape-validated request; frames come back through the ports. */
  request(windowId: number, req: BackendRequest): void;
  /** Cancels a cancellable request on the window's behalf. */
  cancel(windowId: number, id: number): void;
  close(windowId: number): Promise<void>;
  /** Sidecar version and protocol, from the last handshake. */
  sidecarInfo(): { version: string; api: number } | null;
  /** `$serve` on the open vault's engine (remote access); rejects `unavailable` when no engine runs. */
  serve(params: Readonly<Record<string, unknown>>): Promise<unknown>;
  vault: {
    current(): Promise<VaultRef | null>;
    recent(): Promise<VaultRef[]>;
    /** Every opening below asks first (`BoundaryPorts.confirm`); null means the user said no. */
    choose(windowId: number): Promise<VaultRef | null>;
    /** `windowId`: the window that asked, which the question is shown over (the main window when omitted). */
    openDefault(windowId?: number): Promise<VaultRef | null>;
    open(vaultId: string, windowId?: number): Promise<VaultRef | null>;
    forget(vaultId: string): Promise<void>;
    reveal(noteId: string | undefined): Promise<void>;
  };
  /**
   * Opens `folder` (created when missing) or else the last vault, once at start-up. Never shows a dialog and
   * never rejects: a failure comes back as text for the caller's own error screen.
   */
  startup(folder: string | null): Promise<StartupResult>;
  /** The vault the folder belongs to, when it is the open one: used by file opening. */
  currentRoot(): string | null;
  resolveInCurrent(path: string): Promise<string | null>;
  liveness(): void;
  shutdown(): Promise<void>;
}

export type StartupResult =
  | { state: "opened" }
  /** Nothing to open yet: the app shows its vault chooser. */
  | { state: "empty" }
  | { state: "failed"; message: string };

export interface BoundaryPorts {
  /** One frame to one window. */
  frame(windowId: number, frame: unknown): void;
  chooseFolder(windowId: number): Promise<string | null>;
  showError(windowId: number | null, message: string): void;
  /**
   * Shows what the folder holds and asks whether to open it as a vault. Resolves true only for the `ok` button;
   * a prompt with `ok: null` is only shown (the folder cannot be used) and resolves false.
   */
  confirm(windowId: number | null, prompt: FolderPrompt): Promise<boolean>;
  showItemInFolder(path: string): void;
  openPath(path: string): Promise<void>;
  /** The vault changed: every window reloads and opens its connection again. */
  vaultChanged(ref: VaultRef | null): void;
  fatal(reason: FatalReason): void;
  /** The vault is being opened (large vaults only): `done` of `total` files are accounted for. */
  opening(done: number, total: number): void;
}

export interface BoundaryDeps {
  ports: BoundaryPorts;
  log: Logger;
  host: Omit<HostOptions, "env"> & { env: NodeJS.ProcessEnv };
  vaultsFile: string;
  documentsDir: string;
  forbidden: ForbiddenContext;
  /** Called after a vault entry is forgotten (its GitHub token is dropped there). */
  onVaultForgotten?: (vaultId: string) => void;
  /** Language of the native "open this folder?" questions, read each time one is shown. */
  lang?: () => PromptLang;
  now?: () => number;
  makeHost?: (
    opts: HostOptions,
    ports: ConstructorParameters<typeof SidecarHost>[1],
  ) => SidecarHost;
}

const PROBLEM_TEXT: Record<FolderProblem, string> = {
  "not-absolute": "Choose a folder.",
  "drive-root": "A whole drive cannot be a vault. Choose or create a folder.",
  home: "Your home folder itself cannot be a vault. Choose a folder inside it.",
  system: "System folders cannot be a vault.",
  app: "This folder belongs to the app and cannot be a vault.",
  "inside-vault-data": "A vault's internal folder cannot be a vault.",
};

const START_TEXT: Record<FatalReason | "failed" | "timeout", string> = {
  timeout: "The storage engine did not answer. It may be blocked by security software.",
  mismatch: "The app and its storage engine do not match. Reinstall the app.",
  usage: "The storage engine could not start. Reinstall the app.",
  "vault-unavailable": "The vault folder is not available.",
  "vault-locked": "This vault is open in another window or program.",
  "too-many-crashes": "The storage engine keeps stopping.",
  failed: "The storage engine could not start.",
};

const SHUTDOWN_WAIT_MS = 8000;

/** The id in `<path>/.postapad/vault.json` (written by the storage engine on its first open), or null. */
function vaultIdAt(path: string): string | null {
  try {
    const v: unknown = JSON.parse(readFileSync(join(path, ".postapad", "vault.json"), "utf8"));
    const id = typeof v === "object" && v !== null ? (v as Record<string, unknown>).id : null;
    return typeof id === "string" && /^[0-9A-HJKMNP-TV-Z]{26}$/i.test(id) ? id.toUpperCase() : null;
  } catch {
    return null;
  }
}

class StartFailure extends Error {}

export function createBoundary(deps: BoundaryDeps): BackendBoundary {
  const { ports, log } = deps;
  const now = deps.now ?? Date.now;
  const win = deps.forbidden.platform === "win32";
  const store = new VaultStore(deps.vaultsFile);
  let host: SidecarHost | null = null;
  let current: VaultEntry | null = null;
  // The host whose first handshake is still running, so a quit does not wait for it.
  let starting: SidecarHost | null = null;
  let quitting = false;
  // Vault switches run one after another (one writer, no timing).
  let chain: Promise<unknown> = Promise.resolve();
  const serial = <T>(fn: () => Promise<T>): Promise<T> => {
    const next = chain.then(fn, fn);
    chain = next.catch(() => undefined);
    return next;
  };

  const refOf = (e: VaultEntry): VaultRef => ({
    id: e.id,
    name: e.name,
    available: existsSync(e.path),
  });

  const makeHost = (): SidecarHost => {
    const opts: HostOptions = deps.host;
    const hostPorts = {
      frame: ports.frame,
      fatal: ports.fatal,
      opening: ports.opening,
      log,
    };
    return deps.makeHost ? deps.makeHost(opts, hostPorts) : new SidecarHost(opts, hostPorts);
  };

  /** Stops the running sidecar and starts one on `path`. Throws a `StartError` (and leaves no vault open). */
  const startOn = async (path: string, create: boolean): Promise<void> => {
    if (host) await host.stop();
    host = null;
    current = null;
    log.setVault(path);
    const h = makeHost();
    starting = h;
    try {
      await h.start(path, create);
    } finally {
      starting = null;
    }
    host = h;
  };

  const switchTo = (
    path: string,
    create: boolean,
    windowId: number | null,
    quiet = false,
  ): Promise<VaultRef> =>
    serial(async () => {
      const previous = current;
      if (current && host?.running && samePath(current.path, path)) return refOf(current);
      try {
        await startOn(path, create);
      } catch (e) {
        const reason = e instanceof StartError ? e.reason : "failed";
        log.error("vault-open-failed", { reason });
        if (quitting) throw new Error("vault-open-failed");
        if (!quiet) ports.showError(windowId, START_TEXT[reason]);
        if (previous) {
          // Put the previous vault back so the windows keep working.
          try {
            await startOn(previous.path, false);
            current = previous;
            // The windows were told nothing yet, but their connections ended with the old process.
            ports.vaultChanged(refOf(previous));
          } catch {
            current = null;
            ports.vaultChanged(null);
          }
        }
        if (quiet) throw new StartFailure(START_TEXT[reason]);
        throw new Error("vault-open-failed");
      }
      const name = basename(path) || path;
      const t = touchEntry(store.all(), path, name, now(), newVaultId, win, vaultIdAt(path));
      store.set(t.list);
      current = t.entry;
      log.info("vault-opened", {});
      const ref = refOf(t.entry);
      ports.vaultChanged(ref);
      return ref;
    });

  const samePath = (a: string, b: string): boolean =>
    win ? a.toLowerCase() === b.toLowerCase() : a === b;

  /** True when `path` is the vault that is open and serving now (opening it again changes nothing). */
  const isOpen = (path: string): boolean =>
    current !== null && host?.running === true && samePath(current.path, path);

  /**
   * Looks at the folder and asks the user before it becomes the vault, in every case: a missing or empty folder
   * (a new vault), a folder with other files, a vault from elsewhere, a vault used here before, and the warnings
   * that can come with each (inside another vault, vaults inside it, a code project, a copy, a newer version).
   */
  const askToOpen = async (
    windowId: number | null,
    path: string,
    create: boolean,
  ): Promise<boolean> => {
    const state = await readFolderState(path, store.all(), win);
    const prompt = folderPrompt(state, path, create, deps.lang?.() ?? "en");
    const yes = await ports.confirm(windowId, prompt);
    log.info("vault-folder-asked", { kind: state.kind, marker: state.marker, yes });
    return yes && prompt.ok !== null;
  };

  return {
    open: async (windowId) => {
      if (!host) throw new Error("backend-unavailable");
      const s = await host.open(windowId);
      return { conn: s.conn, epoch: s.epoch, hello: s.hello };
    },
    request: (windowId, req) => {
      if (!host) {
        ports.frame(windowId, {
          t: "res",
          id: req.id,
          conn: 0,
          ok: false,
          error: { code: "unavailable", message: "no vault is open" },
        });
        return;
      }
      host.request(windowId, req);
    },
    cancel: (windowId, id) => {
      host?.cancel(windowId, id);
    },
    close: (windowId) => {
      host?.closeConn(windowId);
      return Promise.resolve();
    },
    sidecarInfo: () => host?.info() ?? null,
    serve: (params) => (host ? host.serve(params) : Promise.reject(new Error("unavailable"))),
    vault: {
      current: () => Promise.resolve(current ? refOf(current) : null),
      recent: () =>
        Promise.resolve(
          [...store.all()].sort((a, b) => b.lastOpenedAt - a.lastOpenedAt).map(refOf),
        ),
      choose: async (windowId) => {
        const path = await ports.chooseFolder(windowId);
        if (path === null) return null;
        const problem = checkChosenFolderResolved(path, deps.forbidden);
        if (problem !== null) {
          ports.showError(windowId, PROBLEM_TEXT[problem]);
          return null;
        }
        if (current && isOpen(path)) return refOf(current);
        if (!(await askToOpen(windowId, path, false))) return null;
        return switchTo(path, false, windowId);
      },
      openDefault: async (windowId) => {
        // On a case-insensitive disk an unrelated "postapad" folder is this folder too: it is checked like any.
        const path = join(deps.documentsDir, "Postapad");
        if (current && isOpen(path)) return refOf(current);
        if (!(await askToOpen(windowId ?? null, path, true))) return null;
        return switchTo(path, true, windowId ?? null);
      },
      open: async (vaultId, windowId) => {
        const e = store.get(vaultId);
        if (!e) throw new Error("unknown-vault");
        if (current && isOpen(e.path)) return refOf(current);
        if (!(await askToOpen(windowId ?? null, e.path, false))) return null;
        return switchTo(e.path, false, windowId ?? null);
      },
      forget: (vaultId) => {
        store.set(forgetEntry(store.all(), vaultId));
        deps.onVaultForgotten?.(vaultId);
        return Promise.resolve();
      },
      reveal: async (noteId) => {
        if (!current || !host) return;
        if (noteId === undefined) {
          await ports.openPath(current.path);
          return;
        }
        const loc = await host.locate(noteId);
        const abs = join(current.path, ...loc.path.split("/"));
        if (!isInside(current.path, abs, deps.forbidden.platform)) {
          log.error("reveal-refused", {});
          throw new Error("outside-vault");
        }
        ports.showItemInFolder(abs);
      },
    },
    startup: async (folder) => {
      try {
        if (folder !== null) {
          await switchTo(folder, true, null, true);
          return { state: "opened" };
        }
        const last = [...store.all()].sort((a, b) => b.lastOpenedAt - a.lastOpenedAt)[0];
        if (!last || !existsSync(last.path)) return { state: "empty" };
        // No dialog at start-up: anything but the same vault as last time (its data gone, another vault in its
        // place, a copy...) goes to the chooser, where opening it asks first.
        const state = await readFolderState(last.path, store.all(), win);
        if (!isPlainKnownVault(state)) {
          log.info("vault-startup-changed", { kind: state.kind, marker: state.marker });
          return { state: "empty" };
        }
        await switchTo(last.path, false, null, true);
        return { state: "opened" };
      } catch (e) {
        return {
          state: "failed",
          message: e instanceof StartFailure ? e.message : START_TEXT.failed,
        };
      }
    },
    currentRoot: () => current?.path ?? null,
    resolveInCurrent: async (path) => {
      if (!host?.running) return null;
      try {
        return (await host.resolve(path)).id;
      } catch {
        return null;
      }
    },
    liveness: () => {
      host?.checkLiveness();
    },
    shutdown: async () => {
      quitting = true;
      // A start that waits for a silent sidecar must not hold up the quit.
      await starting?.stop().catch(() => undefined);
      let timer: NodeJS.Timeout | undefined;
      await Promise.race([
        chain,
        new Promise<void>((resolve) => {
          timer = setTimeout(resolve, SHUTDOWN_WAIT_MS);
        }),
      ]);
      clearTimeout(timer);
      if (host) await host.stop();
      host = null;
    },
  };
}
