import { afterEach, describe, expect, it, vi } from "vitest";
import { openSecretStore, openSyncRecordStore } from "./secret-store";

type Handler = (() => void) | null;

/**
 * A minimal IndexedDB whose transactions behave like WebKit's under load: the transaction finishes in the same task
 * that delivers the request's success event, before the awaiting code's continuation runs.
 */
function installFakeIndexedDb(): { data: Map<string, unknown>; closed: () => number } {
  const data = new Map<string, unknown>();
  let closed = 0;
  const makeRequest = <T>(result: () => T) => {
    const r = {
      result: undefined as T,
      error: null,
      onsuccess: null as Handler,
      onerror: null as Handler,
    };
    return { r, fire: () => ((r.result = result()), r.onsuccess?.()) };
  };
  const db = {
    close: () => {
      closed++;
    },
    transaction() {
      const tx = {
        error: null,
        oncomplete: null as Handler,
        onerror: null as Handler,
        onabort: null as Handler,
        objectStore: () => ({
          get: (k: string) => {
            const q = makeRequest(() => data.get(k));
            setTimeout(() => (q.fire(), tx.oncomplete?.()), 0);
            return q.r;
          },
          put: (v: unknown, k: string) => {
            data.set(k, v);
            const q = makeRequest(() => k);
            setTimeout(() => (q.fire(), tx.oncomplete?.()), 0);
            return q.r;
          },
          delete: (k: string) => {
            data.delete(k);
            const q = makeRequest(() => undefined);
            setTimeout(() => (q.fire(), tx.oncomplete?.()), 0);
            return q.r;
          },
        }),
      };
      return tx;
    },
  };
  vi.stubGlobal("indexedDB", {
    open() {
      const q = makeRequest(() => db);
      setTimeout(() => q.fire(), 0);
      return q.r;
    },
  });
  vi.stubGlobal("IDBKeyRange", { bound: (a: string, b: string) => ({ a, b }) });
  return { data, closed: () => closed };
}

afterEach(() => vi.unstubAllGlobals());

describe("git database transactions", () => {
  it("settle when the transaction completes together with the request's success event", async () => {
    const fake = installFakeIndexedDb();
    const secrets = openSecretStore("postapad-test-git");
    await secrets.put({ any: 1 } as never);
    expect(await secrets.get()).toEqual({ any: 1 });
    await secrets.delete();
    expect(await secrets.get()).toBeNull();

    const sync = openSyncRecordStore("postapad-test-git");
    await sync.put("k", 5);
    expect(await sync.get("k")).toBe(5);
    expect(fake.closed()).toBeGreaterThan(0);
  });
});
