// Browser-test builds only (VITE_E2E=1): runs the real sync engine of this page against a fake GitHub that the test
// reaches through `window.__fakeGitFetch` (Playwright `exposeFunction`), so no request leaves the page. State is kept
// in memory for the life of the page, like a device that has just been set up.
import { formatDateTime, ulid } from "@postapad/core";
import {
  GitHubTransport,
  createGitSyncEngine,
  runtimeTimeout,
  type BaseIndex,
  type BlobIdCacheEntry,
  type FetchLike,
  type SyncReport,
  type SyncState,
  type SyncStateStore,
} from "@postapad/git-sync";
import { getBackend } from "../../notes/store";
import { flushAll } from "../../update/check";
import { getSyncReport, publishSyncReport } from "./report-store";

type FakeFetch = (
  url: string,
  init: { method: string; headers: Record<string, string>; body?: string },
) => Promise<{ status: number; headers: [string, string][]; body: string }>;

interface Hook {
  sync(label?: string): Promise<SyncReport>;
  /** The report the app's own Sync button published last. */
  lastReport(): SyncReport | null;
}

export function installConflictTestHook(): void {
  const w = globalThis as unknown as {
    __fakeGitFetch?: FakeFetch;
    __fakeGitBlobSha?: (b: number[]) => Promise<string>;
    __postapadGit?: Hook;
  };
  const indexes = new Map<string, BaseIndex>();
  const blobIds = new Map<string, string>();
  let current: SyncState | null = null;
  const store: SyncStateStore = {
    load: () => Promise.resolve(current),
    save: (s) => {
      current = s;
      return Promise.resolve();
    },
    update: (_v, change) => {
      current = change(current) ?? current;
      return Promise.resolve(current);
    },
    loadBaseIndex: (_v, c) => Promise.resolve(indexes.get(c) ?? null),
    saveBaseIndex: (_v, i) => {
      indexes.set(i.commit, i);
      return Promise.resolve();
    },
    getBlobIds: (_v, keys) => {
      const out = new Map<string, string>();
      for (const k of keys) {
        const v = blobIds.get(k);
        if (v !== undefined) out.set(k, v);
      }
      return Promise.resolve(out as ReadonlyMap<string, string>);
    },
    putBlobIds: (_v, entries: readonly BlobIdCacheEntry[]) => {
      for (const e of entries) blobIds.set(e.key, e.sha);
      return Promise.resolve();
    },
    clear: () => {
      current = null;
      return Promise.resolve();
    },
  };
  const fetchLike: FetchLike = async (url, init) => {
    const r = await w.__fakeGitFetch!(url, {
      method: init.method,
      headers: init.headers,
      ...(init.body === undefined ? {} : { body: init.body }),
    });
    const headers = new Map(r.headers.map(([k, v]) => [k.toLowerCase(), v]));
    return {
      status: r.status,
      headers: { get: (n: string) => headers.get(n.toLowerCase()) ?? null },
      text: () => Promise.resolve(r.body),
    };
  };
  (w as unknown as { __postapadReport: unknown }).__postapadReport = publishSyncReport;
  w.__postapadGit = {
    lastReport: () => getSyncReport(),
    async sync(label = "web") {
      const repo = { owner: "octo", name: "notes", branch: "main" };
      current ??= {
        v: 1,
        vaultId: "VAULT",
        repo,
        auth: "pat",
        connectedAt: Date.now(),
        deviceLabel: label,
        base: null,
        visibility: null,
        publicBarDismissed: false,
        mode: "two-way",
        lastSync: null,
        skippedPaths: [],
      };
      const transport = new GitHubTransport({
        repo,
        auth: {
          id: "pat",
          status: () => Promise.reject(new Error("unused")),
          getToken: () => Promise.resolve("test-token"),
          signOut: () => Promise.resolve(),
        },
        fetch: fetchLike,
        sleep: (ms) => new Promise((r) => globalThis.setTimeout(r, ms)),
        startTimeout: runtimeTimeout,
      });
      const engine = createGitSyncEngine({
        vaultId: "VAULT",
        storage: getBackend(),
        transport,
        state: store,
        // The fake GitHub gives blobs ids of its own, so the test process computes them.
        hasher: { blobSha: (bytes) => w.__fakeGitBlobSha!(Array.from(bytes)) },
        lock: { runExclusive: (_n, fn) => fn() },
        clock: { now: () => Date.now(), isoNow: () => formatDateTime(Date.now()) },
        newId: () => ulid(),
        flushSaves: flushAll,
      });
      const report = await engine.sync();
      publishSyncReport(report);
      const e = report.error as unknown as { message?: string; code?: string } | undefined;
      return e ? { ...report, error: { message: e.message, code: e.code } as never } : report;
    },
  };
}
