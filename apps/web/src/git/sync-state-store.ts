// Web `SyncStateStore` (docs/GIT-SYNC.md section 4): the state of a vault, its base index and its blob id cache as
// records of the profile's git database. Never committed, never in a settings export or a debug report.
import type {
  BaseIndex,
  BlobIdCacheEntry,
  GitSha,
  SyncState,
  SyncStateStore,
} from "@postapad/git-sync";
import type { SyncRecordStore } from "./secret-store";

const stateKey = (vaultId: string): string => `state:${vaultId}:v1`;
const baseKey = (vaultId: string, commit: string): string => `base:${vaultId}:${commit}`;
const blobKey = (vaultId: string, key: string): string => `blob:${vaultId}:${key}`;

const isState = (v: unknown): v is SyncState =>
  typeof v === "object" && v !== null && (v as { v?: unknown }).v === 1;

export function createSyncStateStore(records: SyncRecordStore): SyncStateStore {
  const store: SyncStateStore = {
    async load(vaultId) {
      const v = await records.get(stateKey(vaultId));
      return isState(v) ? v : null;
    },
    save: (state) => records.put(stateKey(state.vaultId), state),
    async update(vaultId, change) {
      const current = await store.load(vaultId);
      const next = change(current);
      if (next === null) return current;
      await records.put(stateKey(vaultId), next);
      return next;
    },
    async loadBaseIndex(vaultId, commit) {
      const v = (await records.get(baseKey(vaultId, commit))) as BaseIndex | null;
      return v !== null && v.commit === commit ? v : null;
    },
    async saveBaseIndex(vaultId, index) {
      // One index per vault is enough: the newest one replaces the older ones.
      await records.deletePrefix(`base:${vaultId}:`);
      await records.put(baseKey(vaultId, index.commit), index);
    },
    async getBlobIds(vaultId, keys) {
      const out = new Map<string, GitSha>();
      const values = await records.getMany(keys.map((k) => blobKey(vaultId, k)));
      keys.forEach((k, i) => {
        const v = values[i];
        if (typeof v === "string") out.set(k, v);
      });
      return out;
    },
    async putBlobIds(vaultId, entries: readonly BlobIdCacheEntry[]) {
      await records.putMany(entries.map((e) => [blobKey(vaultId, e.key), e.sha] as const));
    },
    async clear(vaultId) {
      await records.deletePrefix(`state:${vaultId}:`);
      await records.deletePrefix(`base:${vaultId}:`);
      await records.deletePrefix(`blob:${vaultId}:`);
    },
  };
  return store;
}
