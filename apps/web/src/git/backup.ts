// The git backup as the settings section and the warning bar see it (docs/GIT-SYNC.md sections 4, 5 and 9). One
// controller per page: connect (records the connection time on the first connect of a repository), disconnect, Sync
// (re-checks visibility first), the pending-changes count and the public-repository bar. It makes no request until the
// user connects, and every request goes through the connection's transport. Pure TypeScript with injected parts.
import type { EpochMs } from "@postapad/core";
import {
  isGitSyncErrorShape,
  type GitSyncEngine,
  type GitSyncErrorInfo,
  type LastSync,
  type PatConnectRequest,
  type RepoTarget,
  type RepoTransport,
  type RepoVisibility,
  type SyncReport,
  type SyncState,
  type SyncStateStore,
} from "@postapad/git-sync";
import type { GitConnection } from "./connection";
import { setGitOriginWanted } from "./origin-flag";
import { setConflictPairs, setConflictPairClearer } from "./conflicts/pairs";
import { publishSyncReport } from "./conflicts/report-store";

export interface BackupDeps {
  readonly vaultId: string;
  readonly connection: GitConnection;
  readonly state: SyncStateStore;
  /** Builds the engine over the connected repository's transport. */
  readonly engine: (transport: RepoTransport) => GitSyncEngine;
  readonly now: () => EpochMs;
  readonly deviceLabel: string;
  /** Runs `fn` holding the vault's git lock, waiting for a sync in another window to finish. */
  readonly withLock: <T>(fn: () => Promise<T>) => Promise<T>;
  /** Why Sync cannot run in this window (read-only tab, no cross-window lock), or `null`. */
  readonly syncBlocked: () => SyncBlock | null;
}

export type SyncBlock = "read-only" | "no-locks";

export interface BackupView {
  /** `loading` until the first read of the connection and the stored state. */
  readonly phase: "loading" | "disconnected" | "connected";
  readonly target: RepoTarget | null;
  readonly visibility: RepoVisibility | null;
  readonly connectedAt: EpochMs | null;
  readonly lastSync: LastSync | null;
  /** Local changes not yet pushed; `null` while unknown. */
  readonly pending: number | null;
  readonly busy: "connecting" | "syncing" | null;
  readonly error: GitSyncErrorInfo | null;
  /** The report of the last sync run in this window. */
  readonly report: SyncReport | null;
  /** The token is kept for this session only. */
  readonly sessionOnly: boolean;
  /** The device can keep a token across restarts. */
  readonly canRemember: boolean;
  /** The public-repository warning bar is shown. */
  readonly publicBar: boolean;
}

const sameRepo = (a: RepoTarget, b: RepoTarget): boolean =>
  a.owner === b.owner && a.name === b.name && a.branch === b.branch;

/** The state after a successful connect: the same repository keeps its connection time and base, another one starts fresh. */
export function stateAfterConnect(
  prev: SyncState | null,
  p: {
    readonly vaultId: string;
    readonly target: RepoTarget;
    readonly visibility: RepoVisibility;
    readonly now: EpochMs;
    readonly deviceLabel: string;
  },
): SyncState {
  if (prev !== null && sameRepo(prev.repo, p.target))
    return withVisibility({ ...prev, auth: "pat" }, p.visibility);
  return {
    v: 1,
    vaultId: p.vaultId,
    repo: p.target,
    auth: "pat",
    connectedAt: p.now,
    deviceLabel: p.deviceLabel,
    base: null,
    visibility: p.visibility,
    publicBarDismissed: false,
    mode: "two-way",
    lastSync: null,
    skippedPaths: [],
  };
}

/** Records the visibility seen now; the dismissal of the public bar is forgotten when the visibility changed. */
export function withVisibility(state: SyncState, visibility: RepoVisibility): SyncState {
  if (state.visibility === visibility) return state;
  return { ...state, visibility, publicBarDismissed: false };
}

/** The warning bar shows for a public repository until the user dismisses it for this visibility. */
export const publicBarShown = (state: SyncState | null): boolean =>
  state !== null && state.visibility === "public" && !state.publicBarDismissed;

const asInfo = (e: unknown): GitSyncErrorInfo =>
  isGitSyncErrorShape(e)
    ? { code: e.code, message: e.message }
    : { code: "network", message: "Could not reach GitHub" };

export interface BackupController {
  getView(): BackupView;
  subscribe(fn: () => void): () => void;
  /** Reads the connection and the stored state (no network). */
  refresh(): Promise<void>;
  /** Reads the pending-changes count from storage (no network). */
  refreshPending(): Promise<void>;
  connect(request: PatConnectRequest): Promise<boolean>;
  disconnect(): Promise<void>;
  sync(): Promise<void>;
  dismissBar(): Promise<void>;
  /** Why Sync cannot run in this window, or `null`. */
  syncBlocked(): SyncBlock | null;
}

export function createBackupController(deps: BackupDeps): BackupController {
  let state: SyncState | null = null;
  let view: BackupView = {
    phase: "loading",
    target: null,
    visibility: null,
    connectedAt: null,
    lastSync: null,
    pending: null,
    busy: null,
    error: null,
    report: null,
    sessionOnly: false,
    canRemember: false,
    publicBar: false,
  };
  const listeners = new Set<() => void>();
  const set = (patch: Partial<BackupView>): void => {
    view = { ...view, ...patch };
    listeners.forEach((fn) => fn());
  };
  const fromState = (): Partial<BackupView> => ({
    visibility: state?.visibility ?? null,
    connectedAt: state?.connectedAt ?? null,
    lastSync: state?.lastSync ?? null,
    publicBar: publicBarShown(state),
  });
  const publishPairs = (): void => setConflictPairs(state?.conflicts);
  const engine = async (): Promise<GitSyncEngine> => deps.engine(await deps.connection.transport());
  /** A fresh read-modify-write of the stored state inside the git lock; never writes a copy held in memory. */
  const change = async (fn: (cur: SyncState | null) => SyncState | null): Promise<void> => {
    state = await deps.withLock(() => deps.state.update(deps.vaultId, fn));
  };

  async function refresh(): Promise<void> {
    const status = await deps.connection.status();
    state = await deps.state.load(deps.vaultId);
    publishPairs();
    const connected = status.state === "signed-in" && status.target !== null;
    // No token any more (never connected after "Reload and allow GitHub", or a session-only token lost in a reload):
    // the next start must not admit GitHub (takes effect after the next reload). Connecting sets the flag again.
    if (!connected) setGitOriginWanted(false);
    // A token without a stored state (state lost): the connection is real but its time is unknown.
    set({
      phase: connected ? "connected" : "disconnected",
      target: status.target,
      sessionOnly: status.sessionOnly,
      canRemember: status.canRemember,
      ...(connected ? fromState() : { ...fromState(), publicBar: false }),
    });
  }

  setConflictPairClearer(async (copyId) => {
    await change((st) => {
      if (st?.conflicts?.[copyId] === undefined) return null;
      const rest = Object.fromEntries(Object.entries(st.conflicts).filter(([k]) => k !== copyId));
      return { ...st, conflicts: rest };
    });
    publishPairs();
  });

  async function refreshPending(): Promise<void> {
    if (view.phase !== "connected") return;
    try {
      const p = await (await engine()).pendingChanges();
      set({ pending: p.pending });
    } catch {
      set({ pending: null });
    }
  }

  return {
    getView: () => view,
    subscribe(fn) {
      listeners.add(fn);
      return () => listeners.delete(fn);
    },
    refresh,
    refreshPending,
    async connect(request) {
      set({ busy: "connecting", error: null });
      try {
        const r = await deps.connection.connect(request);
        const target = r.status.target;
        if (target === null) throw new Error("no target");
        await change((prev) =>
          stateAfterConnect(prev, {
            vaultId: deps.vaultId,
            target,
            visibility: r.repo.visibility,
            now: deps.now(),
            deviceLabel: deps.deviceLabel,
          }),
        );
        set({ busy: null });
        await refresh();
        await refreshPending();
        return true;
      } catch (e) {
        set({ busy: null, error: asInfo(e) });
        return false;
      }
    },
    async disconnect() {
      set({ error: null });
      try {
        await deps.connection.disconnect();
        await deps.withLock(() => deps.state.clear(deps.vaultId));
        state = null;
        set({ pending: null, report: null });
        await refresh();
      } catch (e) {
        set({ error: asInfo(e) });
      }
    },
    async sync() {
      if (view.phase !== "connected" || view.busy !== null || deps.syncBlocked() !== null) return;
      set({ busy: "syncing", error: null, report: null });
      try {
        const eng = await engine();
        // The engine checks the visibility again and resets the dismissal when it changed.
        const report = await eng.sync();
        state = await deps.state.load(deps.vaultId);
        publishPairs();
        // The engine stores the result of a sync that moved the base; a failed one is recorded here.
        if (report.outcome === "failed" || report.outcome === "remote-moved")
          await change((cur) =>
            cur !== null && (cur.lastSync?.at ?? 0) < report.finishedAt
              ? {
                  ...cur,
                  lastSync: {
                    at: report.finishedAt,
                    outcome: "failed",
                    head: cur.lastSync?.head ?? null,
                  },
                }
              : null,
          );
        // Published last: whoever sees the report finds the stored state and the conflict pairs it describes.
        publishSyncReport(report);
        set({ busy: null, report, error: report.error ?? null, ...fromState() });
        await refreshPending();
      } catch (e) {
        const error = asInfo(e);
        if (error.code !== "signed-out")
          await change((cur) =>
            cur === null
              ? null
              : {
                  ...cur,
                  lastSync: { at: deps.now(), outcome: "failed", head: cur.lastSync?.head ?? null },
                },
          ).catch(() => undefined);
        set({ busy: null, error, ...fromState() });
      }
    },
    syncBlocked: () => deps.syncBlocked(),
    async dismissBar() {
      await change((cur) =>
        cur === null || cur.publicBarDismissed ? null : { ...cur, publicBarDismissed: true },
      );
      set(fromState());
    },
  };
}
