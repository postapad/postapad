// Unfinished incoming transfers: listing, expiry, discard and the storage check.
import { describe, expect, it } from "vitest";
import { MemoryTransferStore, type TransferRecord } from "@postapad/protocol";
import type { PairRecord } from "../devices-store";
import {
  PARTIAL_MAX_AGE_MS,
  STORAGE_HEADROOM_BYTES,
  discardPartial,
  expirePartials,
  listPartials,
  storageFits,
} from "./partials";

const DAY = 24 * 60 * 60 * 1000;
const record = (tid: string, over: Partial<TransferRecord> = {}): TransferRecord => ({
  tid,
  peer: "fp-a",
  name: `${tid}.zip`,
  size: 1000,
  chunkSize: 100,
  sha256: "00".repeat(32),
  state: "receiving",
  createdAt: 0,
  ...over,
});

describe("unfinished transfers", () => {
  it("lists partials with received bytes and the device name, not verified bundles", async () => {
    const store = new MemoryTransferStore();
    await store.put(record("a", { createdAt: 5 }));
    await store.putChunk("a", 0, new Uint8Array(100));
    await store.putChunk("a", 1, new Uint8Array(100));
    await store.put(record("done", { state: "verified" }));
    const pairs = [{ name: "Phone", noisePublic: new Uint8Array(32) } as PairRecord];
    const list = await listPartials(store, pairs, () => "fp-a");
    expect(list).toEqual([
      { tid: "a", name: "a.zip", size: 1000, received: 200, from: "Phone", startedAt: 5 },
    ]);
    expect(await listPartials(store, pairs, () => "fp-a", new Set(["a"]))).toEqual([]);
  });

  it("expires only old partials: never a verified bundle, a fresh partial or a running one", async () => {
    const store = new MemoryTransferStore();
    const now = 100 * DAY;
    await store.put(record("old", { createdAt: now - PARTIAL_MAX_AGE_MS - 1 }));
    await store.putChunk("old", 0, new Uint8Array(1));
    await store.put(record("running", { createdAt: 0 }));
    await store.put(record("fresh", { createdAt: now - DAY }));
    await store.put(record("bundle", { createdAt: 0, state: "verified" }));
    expect(await expirePartials(store, now, new Set(["running"]))).toBe(1);
    expect((await store.list()).map((r) => r.tid).sort()).toEqual(["bundle", "fresh", "running"]);
    expect(await store.chunkIndexes("old")).toEqual([]);
  });

  it("discard removes a partial and its chunks but leaves a verified bundle alone", async () => {
    const store = new MemoryTransferStore();
    await store.put(record("p"));
    await store.putChunk("p", 0, new Uint8Array(1));
    await store.put(record("v", { state: "verified" }));
    expect(await discardPartial(store, "p")).toBe(true);
    expect(await discardPartial(store, "v")).toBe(false);
    expect(await discardPartial(store, "missing")).toBe(false);
    expect((await store.list()).map((r) => r.tid)).toEqual(["v"]);
    expect(await store.chunkIndexes("p")).toEqual([]);
  });
});

describe("storage check", () => {
  const est = (quota: number | undefined, usage: number | undefined) => () =>
    Promise.resolve({ quota, usage } as StorageEstimate);
  it("refuses an offer that cannot fit and accepts one that can", async () => {
    const free = 100 * 1024 * 1024;
    expect(await storageFits(free - STORAGE_HEADROOM_BYTES, est(free, 0))).toBe(true);
    expect(await storageFits(free - STORAGE_HEADROOM_BYTES + 1, est(free, 0))).toBe(false);
  });
  it("does not block when the browser cannot tell", async () => {
    expect(await storageFits(1e12, undefined)).toBe(true);
    expect(await storageFits(1e12, est(undefined, undefined))).toBe(true);
    expect(await storageFits(1e12, () => Promise.reject(new Error("no")))).toBe(true);
  });
});
