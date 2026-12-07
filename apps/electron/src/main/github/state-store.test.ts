import { describe, expect, it } from "vitest";
import {
  createGitSyncStateService,
  pruneBlobIds,
  validateSyncStateCall,
  type GitStatePart,
} from "./state-store";

const A = "a".repeat(40);
const B = "b".repeat(40);
const C = "c".repeat(40);

function rig(vault: string | null = "v1") {
  const disk = new Map<string, unknown>();
  const writes: string[] = [];
  let failNext = false;
  const key = (id: string, part: GitStatePart): string => `${id}/${part}`;
  const make = (): ReturnType<typeof createGitSyncStateService> =>
    createGitSyncStateService({
      files: {
        read: (id, part) =>
          Promise.resolve(
            disk.has(key(id, part)) ? JSON.parse(JSON.stringify(disk.get(key(id, part)))) : null,
          ),
        write: async (id, part, v) => {
          await Promise.resolve();
          if (failNext) {
            failNext = false;
            throw new Error("disk full");
          }
          writes.push(part);
          disk.set(key(id, part), JSON.parse(JSON.stringify(v)));
        },
        remove: (id) => {
          disk.delete(key(id, "state"));
          disk.delete(key(id, "base"));
          return Promise.resolve();
        },
      },
      currentVaultId: () => Promise.resolve(vault),
    });
  return {
    svc: make(),
    make,
    disk,
    writes,
    failNext: () => {
      failNext = true;
    },
  };
}

describe("desktop sync state service", () => {
  it("keeps state, base index and blob ids; a new process reads them back", async () => {
    const r = rig();
    expect(await r.svc.call("load", undefined)).toBeNull();
    await r.svc.call("putBlobIds", [{ key: "note:X:1", sha: B }]);
    await r.svc.call("saveBaseIndex", { commit: A, entries: [{ path: "a.md", sha: B }] });
    await r.svc.call("save", { v: 1, vaultId: "v1" });
    const again = r.make();
    expect(await again.call("load", undefined)).toEqual({ v: 1, vaultId: "v1" });
    expect(await again.call("loadBaseIndex", A)).toEqual({
      commit: A,
      entries: [{ path: "a.md", sha: B }],
    });
    expect(await again.call("loadBaseIndex", B)).toBeNull();
    expect(await again.call("getBlobIds", ["note:X:1", "missing", "constructor"])).toEqual({
      "note:X:1": B,
    });
  });

  it("keeps the base index in its own file and rewrites it only for a new base", async () => {
    const r = rig();
    await r.svc.call("saveBaseIndex", { commit: A, entries: [{ sha: B }] });
    r.writes.length = 0;
    await r.svc.call("save", { v: 1 });
    await r.svc.call("putBlobIds", [{ key: "k", sha: B }]);
    expect(r.writes).toEqual(["state", "state"]);
  });

  it("prunes the blob id cache to what the new base index lists", async () => {
    const r = rig();
    await r.svc.call("putBlobIds", [
      { key: "note:1:1", sha: A },
      { key: "note:2:1", sha: B },
    ]);
    await r.svc.call("saveBaseIndex", { commit: C, entries: [{ sha: A }] });
    expect(await r.make().call("getBlobIds", ["note:1:1", "note:2:1"])).toEqual({ "note:1:1": A });
    expect(
      pruneBlobIds(
        new Map([
          ["k", A],
          ["j", B],
        ]),
        [{ sha: B }, { path: "x" }],
      ),
    ).toEqual(new Map([["j", B]]));
  });

  it("orders overlapping calls and survives a failed write", async () => {
    const r = rig();
    r.failNext();
    const failed = r.svc.call("save", { v: 1, n: 1 });
    const next = r.svc.call("save", { v: 1, n: 2 });
    await expect(failed).rejects.toThrow("disk full");
    await next;
    expect((r.disk.get("v1/state") as { state: { n: number } }).state.n).toBe(2);
    // Memory was dropped after the failure: what loads is what the disk holds.
    expect(await r.svc.call("load", undefined)).toEqual({ v: 1, n: 2 });
  });

  it("clear and forget delete the files", async () => {
    const r = rig();
    await r.svc.call("save", { v: 1 });
    await r.svc.call("saveBaseIndex", { commit: A, entries: [] });
    await r.svc.call("clear", undefined);
    expect(r.disk.size).toBe(0);
    await r.svc.call("save", { v: 1 });
    await r.svc.forget("v1");
    expect(r.disk.size).toBe(0);
    expect(await r.svc.call("load", undefined)).toBeNull();
  });

  it("ignores a corrupt file and refuses without an open vault", async () => {
    const r = rig();
    r.disk.set("v1/state", { version: 1, state: { v: 9 }, blobs: { k: "no" } });
    r.disk.set("v1/base", { version: 1, commit: "x", entries: [] });
    expect(await r.svc.call("load", undefined)).toBeNull();
    expect(await r.svc.call("getBlobIds", ["k"])).toEqual({});
    expect(await r.svc.call("loadBaseIndex", A)).toBeNull();
    await expect(rig(null).svc.call("load", undefined)).rejects.toThrow();
  });

  it("refuses base index entries that are not flat or are too big", () => {
    const call = (entries: unknown[]) =>
      validateSyncStateCall({ op: "saveBaseIndex", arg: { commit: A, entries } });
    expect(call([{ path: "a.md", sha: B, size: 1, noteId: null, title: "t" }])).not.toBeNull();
    expect(call([{ path: "a.md", nested: { deep: ["x"] } }])).toBeNull();
    expect(call([{ path: "a.md", list: ["x"] }])).toBeNull();
    expect(call([{ a: 1, b: 2, c: 3, d: 4, e: 5, f: 6, g: 7, h: 8, i: 9 }])).toBeNull();
    expect(call([{ title: "x".repeat(50_000_000) }])).toBeNull();
  });

  it("validates calls", () => {
    expect(validateSyncStateCall({ op: "load" })).not.toBeNull();
    expect(validateSyncStateCall({ op: "load", arg: 1 })).toBeNull();
    expect(validateSyncStateCall({ op: "bogus" })).toBeNull();
    expect(validateSyncStateCall({ op: "loadBaseIndex", arg: A })).not.toBeNull();
    expect(validateSyncStateCall({ op: "putBlobIds", arg: [{ key: "k", sha: A }] })).not.toBeNull();
  });
});
