// A simulated device: in-memory storage, in-memory sync state, the real transport against a fake GitHub.
import { MemoryBackend, type StorageBackend } from "@postapad/core";
import {
  GitHubTransport,
  createGitSyncEngine,
  type AuthProvider,
  type BaseIndex,
  type BlobIdCacheEntry,
  type GitSyncEngine,
  type LedgerHeadInfo,
  type RequestTimeout,
  type SyncState,
  type SyncStateStore,
} from "../../src/index";
import { FakeGitHub, fakeHasher } from "./fake-github";

export function memoryStateStore(
  initial?: SyncState,
): SyncStateStore & { current: SyncState | null } {
  const indexes = new Map<string, BaseIndex>();
  const blobIds = new Map<string, string>();
  const self = {
    current: initial ?? null,
    load: () => Promise.resolve(self.current),
    save: (s: SyncState) => {
      self.current = s;
      return Promise.resolve();
    },
    update: (
      _v: string,
      change: (c: SyncState | null) => SyncState | null,
    ): Promise<SyncState | null> => {
      self.current = change(self.current) ?? self.current;
      return Promise.resolve(self.current);
    },
    loadBaseIndex: (_v: string, commit: string) => Promise.resolve(indexes.get(commit) ?? null),
    saveBaseIndex: (_v: string, i: BaseIndex) => {
      indexes.set(i.commit, i);
      return Promise.resolve();
    },
    getBlobIds: (_v: string, keys: readonly string[]) => {
      const out = new Map<string, string>();
      for (const k of keys) {
        const v = blobIds.get(k);
        if (v !== undefined) out.set(k, v);
      }
      return Promise.resolve(out as ReadonlyMap<string, string>);
    },
    putBlobIds: (_v: string, entries: readonly BlobIdCacheEntry[]) => {
      for (const e of entries) blobIds.set(e.key, e.sha);
      return Promise.resolve();
    },
    clear: () => {
      self.current = null;
      return Promise.resolve();
    },
  };
  return self;
}

export const ulidOf = (n: number): string => `01JH${String(n).padStart(22, "0")}`;

export interface Device {
  readonly storage: StorageBackend;
  readonly store: ReturnType<typeof memoryStateStore>;
  readonly engine: GitSyncEngine;
  readonly fake: FakeGitHub;
  readonly transport: GitHubTransport;
}

export interface DeviceOptions {
  readonly fake: FakeGitHub;
  readonly vaultId?: string;
  readonly label?: string;
  readonly storage?: StorageBackend;
  readonly base?: { commit: string; tree: string } | null;
  readonly iso?: string;
  readonly newIds?: readonly string[];
  /** First counter for generated ids when `newIds` runs out. */
  readonly idStart?: number;
  readonly mode?: "two-way" | "push-only";
  /** Desktop: the vault's own `.postapad/vault.json` text for the first push. */
  readonly vaultJsonText?: () => Promise<string | null>;
  /** Web: whether another window edits the note (the engine then holds the remote change back). */
  readonly heldNoteIds?: () => Promise<ReadonlySet<string>>;
  /** The ledger head committed with each push (a moving head can be returned by a closure). */
  readonly ledgerHead?: () => Promise<LedgerHeadInfo | null>;
}

export function makeDevice(o: DeviceOptions): Device {
  const { fake } = o;
  const vaultId = o.vaultId ?? "VAULT";
  const storage = o.storage ?? new MemoryBackend();
  const auth: AuthProvider = {
    id: "pat",
    status: () => Promise.reject(new Error("unused")),
    getToken: () => Promise.resolve(fake.token),
    signOut: () => Promise.resolve(),
  };
  const transport = new GitHubTransport({
    repo: { owner: fake.owner, name: fake.name, branch: "main" },
    auth,
    fetch: fake.fetch,
    sleep: () => Promise.resolve(),
    startTimeout: (): RequestTimeout => ({
      expired: new Promise<void>(() => undefined),
      cancel: () => undefined,
    }),
  });
  const store = memoryStateStore({
    v: 1,
    vaultId,
    repo: { owner: fake.owner, name: fake.name, branch: "main" },
    auth: "pat",
    connectedAt: 0,
    deviceLabel: o.label ?? "laptop",
    base: o.base ? { ...o.base, syncedAt: 0 } : null,
    visibility: null,
    publicBarDismissed: false,
    mode: o.mode ?? "two-way",
    lastSync: null,
    skippedPaths: [],
  });
  const queue = [...(o.newIds ?? [])];
  let counter = o.idStart ?? 1;
  let tick = 1_000;
  const engine = createGitSyncEngine({
    vaultId,
    storage,
    transport,
    state: store,
    hasher: fakeHasher,
    lock: { runExclusive: (_n, fn) => fn() },
    clock: {
      now: () => tick++,
      isoNow: () => o.iso ?? "2026-12-06T14:03:22+09:00",
    },
    newId: () => queue.shift() ?? ulidOf(counter++),
    flushSaves: () => Promise.resolve(),
    ...(o.vaultJsonText ? { vaultJsonText: o.vaultJsonText } : {}),
    ...(o.heldNoteIds ? { heldNoteIds: o.heldNoteIds } : {}),
    ...(o.ledgerHead ? { ledgerHead: o.ledgerHead } : {}),
  });
  return { storage, store, engine, fake, transport };
}
