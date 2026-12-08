// An offer is checked before anything stored is touched, and a stored bundle is never deleted by one. Also the
// early refusal of an offer that cannot fit.
import { describe, expect, it } from "vitest";
import { MemoryTransferStore, TransferEndpoint } from "../src";
import { FakeChannel, fromJson, pause, sha256, toJson } from "./transfer-helpers";

const TID = "ba7816bf8f01cfea414140de5dae2223";
const SHA = "ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad";

async function run(opts: {
  preload?: { peer: string; state: "receiving" | "verified"; sha256?: string; size?: number };
  offer?: Record<string, unknown>;
  canFit?: (size: number) => boolean;
  ask?: boolean;
}) {
  const store = new MemoryTransferStore();
  if (opts.preload)
    await store.put({
      tid: TID,
      peer: opts.preload.peer,
      name: "a.zip",
      size: opts.preload.size ?? 3,
      chunkSize: 2,
      sha256: opts.preload.sha256 ?? SHA,
      state: opts.preload.state,
      createdAt: 1,
    });
  await store.putChunk(TID, 0, Uint8Array.of(97, 98));
  const channel = new FakeChannel();
  let asked = 0;
  const failed: string[] = [];
  new TransferEndpoint({
    channel,
    store,
    peer: "peer-a",
    sha256,
    onOffer: () => {
      asked++;
      return opts.ask ?? true;
    },
    ...(opts.canFit ? { canFit: opts.canFit } : {}),
    onFailed: (f) => failed.push(f.code),
  });
  channel.push(
    fromJson({ t: "offer", size: 3, chunkSize: 2, name: "a.zip", sha256: SHA, ...opts.offer }, TID),
  );
  for (let k = 0; k < 5; k++) await pause();
  return { store, asked, failed, out: channel.take().map((m) => toJson(m)) };
}

describe("offer guard", () => {
  it("keeps a verified bundle when another device offers the same bytes, and answers done", async () => {
    const r = await run({ preload: { peer: "peer-b", state: "verified" } });
    expect((await r.store.get(TID))?.state).toBe("verified");
    expect(await r.store.chunkIndexes(TID)).toEqual([0]);
    expect(r.out.map((m) => m.t)).toEqual(["done"]);
    expect(r.asked).toBe(0);
  });

  it("keeps a verified bundle when an offer disagrees with it, and refuses the offer", async () => {
    const r = await run({ preload: { peer: "peer-a", state: "verified", size: 9 } });
    expect((await r.store.get(TID))?.state).toBe("verified");
    expect(r.out.map((m) => m.t)).toEqual(["cancel"]);
  });

  it("keeps a verified bundle for an offer whose id is not its hash", async () => {
    const r = await run({
      preload: { peer: "peer-a", state: "verified" },
      offer: { sha256: "11".repeat(32) },
    });
    expect((await r.store.get(TID))?.state).toBe("verified");
    expect(r.out.map((m) => m.t)).toEqual(["cancel"]);
  });

  it("still replaces an unfinished partial of another device", async () => {
    const r = await run({ preload: { peer: "peer-b", state: "receiving" } });
    expect((await r.store.get(TID))?.peer).toBe("peer-a");
    expect(r.out.map((m) => m.t)).toEqual(["accept"]);
  });
});

describe("storage check", () => {
  it("refuses an offer that does not fit before asking the user, and reports a failure", async () => {
    const r = await run({ canFit: () => false });
    expect(r.asked).toBe(0);
    expect(r.out.map((m) => m.t)).toEqual(["cancel"]);
    expect(r.failed).toEqual(["failed"]);
    expect(await r.store.get(TID)).toBeNull();
  });

  it("goes on to ask when it fits", async () => {
    const r = await run({ canFit: () => true });
    expect(r.asked).toBe(1);
    expect(r.out.map((m) => m.t)).toEqual(["accept"]);
  });
});
