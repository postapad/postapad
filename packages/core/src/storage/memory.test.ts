import { describe, expect, it } from "vitest";
import { createNoteText } from "../format/edit";
import { ulid } from "../format/ulid";
import {
  defineStorageConformance,
  runStorageConformance,
  type ConformanceHarness,
} from "./conformance";
import { isStorageError } from "./errors";
import { MemoryBackend, MemoryStore, type MemoryBackendOptions } from "./memory";
import type { StorageBackend } from "./types";

const stores = new WeakMap<StorageBackend, MemoryStore>();

/** Harness over shared stores: `peer` and `reopen` reuse the store like a second tab / a reload. */
function harness(options: MemoryBackendOptions = {}): ConformanceHarness {
  const open = (store = new MemoryStore()): MemoryBackend => {
    const backend = new MemoryBackend({ ...options, store });
    stores.set(backend, store);
    return backend;
  };
  return {
    create: async () => open(),
    peer: async (b) => open(stores.get(b)),
    reopen: async (b) => {
      await b.close();
      return open(stores.get(b));
    },
  };
}

defineStorageConformance("MemoryBackend conformance", harness(), { describe, it, todo: it.todo });
defineStorageConformance("MemoryBackend without attachments", harness({ blobs: false }), {
  describe,
  it,
});

defineStorageConformance("MemoryBackend without vault files", harness({ vaultFiles: false }), {
  describe,
  it,
});

describe("MemoryBackend", () => {
  const text = (id: string): string =>
    createNoteText(
      {
        id: id as never,
        created: "2026-12-05T10:00:00+09:00",
        updated: "2026-12-05T10:00:00+09:00",
      },
      "x\n",
    );

  it("uses the injected clock for modifiedAt and trashedAt", async () => {
    let t = 1000;
    const b = new MemoryBackend({ now: () => t });
    const id = ulid();
    const s = await b.create(text(id));
    expect(s.modifiedAt).toBe(1000);
    t = 2000;
    expect((await b.trash(id)).trashedAt).toBe(2000);
    expect((await b.read(id)).modifiedAt).toBe(1000);
  });

  it("returns summaries whose metadata cannot be mutated", async () => {
    const b = new MemoryBackend();
    const id = ulid();
    await b.create(text(id).replace("postapad: 1", "topics: [a]\npostapad: 1"));
    const s = await b.read(id);
    expect(Object.isFrozen(s.metadata)).toBe(true);
    expect(Object.isFrozen(s.metadata.topics)).toBe(true);
  });

  it("restores into an existing spelling of a renamed group", async () => {
    const b = new MemoryBackend();
    const id = ulid();
    await b.create(text(id), { group: "Work/a" });
    await b.trash(id);
    await b.renameGroup("Work", "work");
    expect((await b.restore(id)).group).toBe("work/a");
  });

  it("the runner-free entry point reports every case as passing", async () => {
    const results = await runStorageConformance(harness());
    expect(results.filter((r) => !r.ok)).toEqual([]);
    expect(results.length).toBeGreaterThan(30);
  });

  it("pending cases are reported, not run", async () => {
    const results = await runStorageConformance(harness());
    const pending = results.filter((r) => r.pending);
    expect(pending.length).toBeGreaterThan(0);
    expect(pending.every((r) => r.ok && r.error === undefined)).toBe(true);
  });

  it("the suite catches a backend that normalizes line endings", async () => {
    class Normalizing extends MemoryBackend {
      override create(t: string, o?: { group?: string }) {
        return super.create(t.replace(/\r\n?/g, "\n"), o);
      }
    }
    const results = await runStorageConformance({
      create: async () => new Normalizing({ blobs: false }),
    });
    const failed = results.filter((r) => !r.ok).map((r) => r.name);
    expect(failed).toContain("exact text > create + read return every sample byte for byte");
  });

  it("the suite catches a backend whose purge deletes active notes", async () => {
    class Unsafe extends MemoryBackend {
      override async purge(id: string) {
        try {
          return await super.purge(id);
        } catch (e) {
          if (!isStorageError(e, "not-trashed")) throw e;
          await super.trash(id);
          return super.purge(id);
        }
      }
    }
    const results = await runStorageConformance({
      create: async () => new Unsafe({ blobs: false }),
    });
    const failed = results.filter((r) => !r.ok).map((r) => r.name);
    expect(failed).toContain("trash > nothing removes a note that is not in the trash");
  });
});
