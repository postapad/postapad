// Desktop `SyncStateStore` (docs/GIT-SYNC.md section 4): the state, base index and blob id cache of the open vault live
// in a JSON file in Electron's user data folder, owned by the main process; this only forwards each call through the
// bridge. The vault id argument is not sent: main answers for the vault the window has open.
import type {
  BaseIndex,
  BlobIdCacheEntry,
  GitSha,
  SyncState,
  SyncStateStore,
} from "@postapad/git-sync";
import type { DesktopApi } from "../platform";

const isState = (v: unknown): v is SyncState =>
  typeof v === "object" && v !== null && (v as { v?: unknown }).v === 1;

export function createDesktopSyncStateStore(
  github: NonNullable<DesktopApi["github"]>,
): SyncStateStore {
  const store: SyncStateStore = {
    async load() {
      const v = await github.syncState("load");
      return isState(v) ? v : null;
    },
    async save(state) {
      await github.syncState("save", state);
    },
    async update(vaultId, change) {
      const current = await store.load(vaultId);
      const next = change(current);
      if (next === null) return current;
      await store.save(next);
      return next;
    },
    async loadBaseIndex(_vaultId, commit) {
      const v = (await github.syncState("loadBaseIndex", commit)) as BaseIndex | null;
      return v !== null && v.commit === commit ? v : null;
    },
    async saveBaseIndex(_vaultId, index) {
      await github.syncState("saveBaseIndex", index);
    },
    async getBlobIds(_vaultId, keys) {
      const out = new Map<string, GitSha>();
      if (keys.length === 0) return out;
      const v = (await github.syncState("getBlobIds", [...keys])) as Record<string, string>;
      for (const k of keys) {
        const sha = Object.prototype.hasOwnProperty.call(v, k) ? v[k] : undefined;
        if (typeof sha === "string") out.set(k, sha);
      }
      return out;
    },
    async putBlobIds(_vaultId, entries: readonly BlobIdCacheEntry[]) {
      if (entries.length === 0) return;
      await github.syncState(
        "putBlobIds",
        entries.map((e) => ({ key: e.key, sha: e.sha })),
      );
    },
    async clear() {
      await github.syncState("clear");
    },
  };
  return store;
}
