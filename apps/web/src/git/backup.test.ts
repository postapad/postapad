// The git backup controller: connection time, visibility and the public bar, Sync, pending changes. Fakes for the
// connection, the engine and the state store; no network.
import { describe, expect, it, vi } from "vitest";
import type {
  GitSyncEngine,
  RepoInfo,
  RepoTarget,
  RepoTransport,
  SyncReport,
  SyncState,
  SyncStateStore,
} from "@postapad/git-sync";
import {
  createBackupController,
  publicBarShown,
  stateAfterConnect,
  withVisibility,
  type BackupDeps,
  type SyncBlock,
} from "./backup";
import { setGitOriginWanted } from "./origin-flag";
import { parseRepoInput } from "./BackupSection";
import type { GitConnection } from "./connection";
import { createSyncStateStore } from "./sync-state-store";
import type { SyncRecordStore } from "./secret-store";

vi.mock("./origin-flag", () => ({ setGitOriginWanted: vi.fn(), gitOriginWanted: vi.fn() }));

const TARGET: RepoTarget = { owner: "octo", name: "notes", branch: "main" };

function memoryRecords(): SyncRecordStore & { keys(): string[] } {
  const m = new Map<string, unknown>();
  return {
    keys: () => [...m.keys()],
    get: async (k) => m.get(k) ?? null,
    put: async (k, v) => void m.set(k, v),
    getMany: async (ks) => ks.map((k) => m.get(k) ?? null),
    putMany: async (es) => es.forEach(([k, v]) => m.set(k, v)),
    deletePrefix: async (p) => {
      for (const k of [...m.keys()]) if (k.startsWith(p)) m.delete(k);
    },
  };
}

function memoryState(): SyncStateStore & { current: SyncState | null } {
  const o = {
    current: null as SyncState | null,
    load: async () => o.current,
    save: async (s: SyncState) => void (o.current = s),
    update: async (_v: string, change: (c: SyncState | null) => SyncState | null) => {
      o.current = change(o.current) ?? o.current;
      return o.current;
    },
    loadBaseIndex: async () => null,
    saveBaseIndex: async () => undefined,
    getBlobIds: async () => new Map(),
    putBlobIds: async () => undefined,
    clear: async () => void (o.current = null),
  };
  return o;
}

const report = (over: Partial<SyncReport> = {}): SyncReport => ({
  vaultId: "v",
  startedAt: 1,
  finishedAt: 2,
  outcome: "synced",
  rounds: 1,
  pushed: "a".repeat(40),
  head: "a".repeat(40),
  pulledCount: 0,
  pushedCount: 3,
  items: [],
  ...over,
});

function setup(opts: { visibility?: RepoInfo["visibility"] } = {}) {
  let connected = false;
  let visibility = opts.visibility ?? "private";
  let clock = 1000;
  const getRepo = vi.fn(async () => ({
    owner: "octo",
    name: "notes",
    visibility,
    defaultBranch: "main",
    canPush: true,
  }));
  const transport = { getRepo } as unknown as RepoTransport;
  const connectFn = vi.fn(async (): Promise<Awaited<ReturnType<GitConnection["connect"]>>> => {
    connected = true;
    return {
      status: {
        state: "signed-in" as const,
        login: null,
        expiresAt: null,
        sessionOnly: false,
        canRemember: true,
        target: TARGET,
      },
      repo: { owner: "octo", name: "notes", visibility, defaultBranch: "main", canPush: true },
    };
  });
  const connection: GitConnection = {
    platform: "web",
    status: async () => ({
      state: connected ? "signed-in" : "signed-out",
      login: null,
      expiresAt: null,
      sessionOnly: false,
      canRemember: true,
      target: connected ? TARGET : null,
    }),
    connect: connectFn,
    disconnect: async () => void (connected = false),
    transport: async () => transport,
  };
  const state = memoryState();
  // Like the real engine: records the visibility seen and resets the dismissal when it changed.
  const syncFn = vi.fn(async (): Promise<SyncReport> => {
    const st = state.current;
    if (st !== null) state.current = withVisibility(st, visibility);
    return report();
  });
  const engine: GitSyncEngine = {
    sync: () => syncFn(),
    pendingChanges: async () => ({ pending: 2, lastSyncAt: null, base: null }),
  };
  const block: { reason: SyncBlock | null } = { reason: null };
  const deps: BackupDeps = {
    vaultId: "v",
    connection,
    state,
    engine: () => engine,
    now: () => (clock += 1000),
    deviceLabel: "web",
    withLock: (fn) => fn(),
    syncBlocked: () => block.reason,
  };
  const c = createBackupController(deps);
  const req = { owner: "octo", name: "notes", branch: null, token: "ghp_x", remember: true };
  return {
    connectFn,
    syncFn,
    block,
    c,
    state,
    engine,
    connection,
    getRepo,
    req,
    setVisibility: (v: RepoInfo["visibility"]) => (visibility = v),
  };
}

describe("backup controller", () => {
  it("is disconnected and silent before connect", async () => {
    const s = setup();
    await s.c.refresh();
    expect(s.c.getView().phase).toBe("disconnected");
    expect(s.getRepo).not.toHaveBeenCalled();
    expect(s.connectFn).not.toHaveBeenCalled();
  });

  it("clears the per-profile GitHub flag when it settles as disconnected, and keeps it while connected", async () => {
    const s = setup();
    vi.mocked(setGitOriginWanted).mockClear();
    await s.c.refresh();
    expect(setGitOriginWanted).toHaveBeenLastCalledWith(false);
    vi.mocked(setGitOriginWanted).mockClear();
    await s.c.connect(s.req);
    expect(s.c.getView().phase).toBe("connected");
    expect(setGitOriginWanted).not.toHaveBeenCalled();
  });

  it("records the connection time on the first connect and keeps it on a reconnect of the same repository", async () => {
    const s = setup();
    expect(await s.c.connect(s.req)).toBe(true);
    const first = s.state.current!;
    expect(first.connectedAt).toBe(2000);
    expect(first.repo).toEqual(TARGET);
    expect(s.c.getView()).toMatchObject({ phase: "connected", pending: 2, connectedAt: 2000 });
    await s.c.connect(s.req);
    expect(s.state.current!.connectedAt).toBe(2000);
  });

  it("starts fresh for another repository and clears the state on disconnect", () => {
    const prev = stateAfterConnect(null, {
      vaultId: "v",
      target: TARGET,
      visibility: "private",
      now: 5,
      deviceLabel: "web",
    });
    const next = stateAfterConnect(prev, {
      vaultId: "v",
      target: { ...TARGET, name: "other" },
      visibility: "private",
      now: 9,
      deviceLabel: "web",
    });
    expect(next.connectedAt).toBe(9);
    expect(next.base).toBeNull();
  });

  it("shows the public bar for a public repository, remembers the dismissal and shows it again after a visibility change", async () => {
    const s = setup({ visibility: "public" });
    await s.c.connect(s.req);
    expect(s.c.getView().publicBar).toBe(true);
    await s.c.dismissBar();
    expect(s.c.getView().publicBar).toBe(false);
    await s.c.refresh();
    expect(s.c.getView().publicBar).toBe(false);
    // Private: no bar; public again: the dismissal was reset by the change.
    s.setVisibility("private");
    await s.c.sync();
    expect(s.c.getView()).toMatchObject({ visibility: "private", publicBar: false });
    s.setVisibility("public");
    await s.c.sync();
    expect(s.c.getView()).toMatchObject({ visibility: "public", publicBar: true });
  });

  it("runs the engine on every Sync press and shows its report", async () => {
    const s = setup();
    await s.c.connect(s.req);
    await s.c.sync();
    await s.c.sync();
    expect(s.syncFn).toHaveBeenCalledTimes(2);
    expect(s.c.getView().report?.outcome).toBe("synced");
  });

  it("shows a failed sync as an error and records it as the last result", async () => {
    const s = setup();
    await s.c.connect(s.req);
    s.syncFn.mockResolvedValueOnce(
      report({ outcome: "failed", error: { code: "network", message: "x" }, finishedAt: 5000 }),
    );
    await s.c.sync();
    expect(s.c.getView().error?.code).toBe("network");
    expect(s.state.current!.lastSync).toMatchObject({ at: 5000, outcome: "failed" });
  });

  it("does not overwrite another window's newer state when the public bar is dismissed", async () => {
    const s = setup({ visibility: "public" });
    await s.c.connect(s.req);
    // Another window synced meanwhile: a newer base and a conflict pair are stored.
    s.state.current = {
      ...s.state.current!,
      base: { commit: "b".repeat(40), tree: "c".repeat(40), syncedAt: 9 },
      conflicts: { COPY: "ORIG" },
    };
    await s.c.dismissBar();
    expect(s.state.current).toMatchObject({
      publicBarDismissed: true,
      base: { commit: "b".repeat(40) },
      conflicts: { COPY: "ORIG" },
    });
  });

  it("does not run Sync in a read-only window or without cross-window locks", async () => {
    const s = setup();
    await s.c.connect(s.req);
    s.block.reason = "read-only";
    expect(s.c.syncBlocked()).toBe("read-only");
    await s.c.sync();
    expect(s.syncFn).not.toHaveBeenCalled();
    s.block.reason = null;
    await s.c.sync();
    expect(s.syncFn).toHaveBeenCalledOnce();
  });

  it("forgets the state on disconnect", async () => {
    const s = setup();
    await s.c.connect(s.req);
    await s.c.disconnect();
    expect(s.state.current).toBeNull();
    expect(s.c.getView()).toMatchObject({ phase: "disconnected", target: null, publicBar: false });
  });
});

describe("visibility helpers", () => {
  const base = stateAfterConnect(null, {
    vaultId: "v",
    target: TARGET,
    visibility: "public",
    now: 1,
    deviceLabel: "web",
  });
  it("resets the dismissal only when the visibility changes", () => {
    const dismissed = { ...base, publicBarDismissed: true };
    expect(withVisibility(dismissed, "public")).toBe(dismissed);
    expect(withVisibility(dismissed, "private").publicBarDismissed).toBe(false);
    expect(publicBarShown(dismissed)).toBe(false);
    expect(publicBarShown(withVisibility(dismissed, "private"))).toBe(false);
    expect(publicBarShown(base)).toBe(true);
    expect(publicBarShown(null)).toBe(false);
  });
});

describe("sync state store", () => {
  it("keeps the state, the newest base index and the blob ids per vault, and clears one vault only", async () => {
    const records = memoryRecords();
    const store = createSyncStateStore(records);
    const state = stateAfterConnect(null, {
      vaultId: "v1",
      target: TARGET,
      visibility: "private",
      now: 1,
      deviceLabel: "web",
    });
    await store.save(state);
    await store.save({ ...state, vaultId: "v10" });
    await store.saveBaseIndex("v1", { commit: "a".repeat(40), entries: [] });
    await store.saveBaseIndex("v1", { commit: "b".repeat(40), entries: [] });
    await store.putBlobIds("v1", [{ key: "note:A:1", sha: "c".repeat(40) }]);
    expect(await store.load("v1")).toEqual(state);
    expect(await store.loadBaseIndex("v1", "a".repeat(40))).toBeNull();
    expect((await store.loadBaseIndex("v1", "b".repeat(40)))?.commit).toBe("b".repeat(40));
    expect([...(await store.getBlobIds("v1", ["note:A:1", "x"])).entries()]).toEqual([
      ["note:A:1", "c".repeat(40)],
    ]);
    await store.clear("v1");
    expect(await store.load("v1")).toBeNull();
    expect((await store.load("v10"))?.vaultId).toBe("v10");
    expect(records.keys().some((k) => k.includes(":v1:"))).toBe(false);
  });
});

describe("parseRepoInput", () => {
  it("accepts owner/name and a github.com address, and nothing else", () => {
    expect(parseRepoInput(" octo/notes ")).toEqual({ owner: "octo", name: "notes" });
    expect(parseRepoInput("https://github.com/octo/notes.git")).toEqual({
      owner: "octo",
      name: "notes",
    });
    expect(parseRepoInput("octo")).toBeNull();
    expect(parseRepoInput("a/b/c")).toBeNull();
    expect(parseRepoInput("https://evil.example/octo/notes")).toBeNull();
  });
});
