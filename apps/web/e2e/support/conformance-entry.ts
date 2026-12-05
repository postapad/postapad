// Bundled for the browser by storage-idb.spec.ts: registers the storage conformance
// suite against IdbBackend and exposes each case on `window.__conformance`.
import {
  defineStorageConformance,
  type ConformanceHarness,
} from "@postapad/core/storage/conformance";
import type { StorageBackend } from "@postapad/core";
import { IdbBackend, type BlobPlacement } from "../../src/storage/idb-backend";

interface Api {
  run(mode: BlobPlacement, key: string): Promise<void>;
  usesOpfs(): Promise<boolean>;
}
declare global {
  interface Window {
    __conformance: Api;
  }
}

const dbNames = new WeakMap<StorageBackend, string>();
let counter = 0;

function harness(blobs: BlobPlacement): ConformanceHarness {
  const open = async (name: string): Promise<StorageBackend> => {
    const backend = await IdbBackend.open({ name, blobs });
    dbNames.set(backend, name);
    return backend;
  };
  return {
    create: () => open(`postapad-conf-${Date.now().toString(36)}-${counter++}`),
    peer: (backend) => open(dbNames.get(backend)!),
    reopen: async (backend) => {
      await backend.close();
      return open(dbNames.get(backend)!);
    },
    dispose: async (backends) => {
      const name = dbNames.get(backends[0]!);
      if (name) await IdbBackend.destroy(name);
    },
  };
}

const registry = new Map<string, Map<string, () => Promise<void>>>();
for (const mode of ["auto", "idb"] as const) {
  const cases = new Map<string, () => Promise<void>>();
  registry.set(mode, cases);
  const stack: string[] = [];
  defineStorageConformance(mode, harness(mode), {
    describe(name, fn) {
      stack.push(name);
      fn();
      stack.pop();
    },
    it(name, fn) {
      cases.set(`${stack[stack.length - 1]} > ${name}`, fn);
    },
  });
}

window.__conformance = {
  async run(mode, key) {
    const fn = registry.get(mode)?.get(key);
    if (!fn) throw new Error(`Unknown case: ${mode} / ${key}`);
    await fn();
  },
  async usesOpfs() {
    const probe = await IdbBackend.open({ name: "postapad-conf-probe" });
    const result = probe.usesOpfs;
    await probe.close();
    await IdbBackend.destroy("postapad-conf-probe");
    return result;
  },
};
