import { describe, expect, it } from "vitest";
import type { SyncState } from "@postapad/git-sync";
import type { DesktopApi } from "../platform";
import { createDesktopSyncStateStore } from "./desktop-state-store";

const A = "a".repeat(40);

describe("desktop sync state store (bridge proxy)", () => {
  it("forwards each operation without the vault id and maps the replies", async () => {
    const calls: { op: string; arg: unknown }[] = [];
    const github = {
      syncState: (op: string, arg?: unknown) => {
        calls.push({ op, arg });
        if (op === "load") return Promise.resolve({ v: 1, vaultId: "x" });
        if (op === "loadBaseIndex") return Promise.resolve({ commit: A, entries: [] });
        if (op === "getBlobIds") return Promise.resolve({ k1: A });
        return Promise.resolve(undefined);
      },
    } as unknown as NonNullable<DesktopApi["github"]>;
    const store = createDesktopSyncStateStore(github);
    expect((await store.load("v"))?.vaultId).toBe("x");
    await store.save({ v: 1 } as SyncState);
    expect(await store.loadBaseIndex("v", A)).toEqual({ commit: A, entries: [] });
    expect(await store.loadBaseIndex("v", "b".repeat(40))).toBeNull();
    expect([...(await store.getBlobIds("v", ["k1", "k2"]))]).toEqual([["k1", A]]);
    await store.putBlobIds("v", [{ key: "k1", sha: A }]);
    await store.clear("v");
    expect(calls.map((c) => c.op)).toEqual([
      "load",
      "save",
      "loadBaseIndex",
      "loadBaseIndex",
      "getBlobIds",
      "putBlobIds",
      "clear",
    ]);
  });
});
