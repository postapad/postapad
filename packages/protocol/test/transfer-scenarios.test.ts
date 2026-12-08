// The receiver against fixtures/transfer/scenarios.json, over a fake channel, plus the store contract.
import { describe, expect, it } from "vitest";
import {
  MemoryTransferStore,
  type TransferRecord,
  TransferEndpoint,
  transferStoreContract,
} from "../src";
import { bytes, fixture, hex } from "./session-helpers";
import {
  FakeChannel,
  type JsonMessage,
  fromJson,
  pause,
  sha256,
  storeContract,
  toJson,
} from "./transfer-helpers";

interface Case {
  name: string;
  ask: boolean;
  maxSize?: number;
  preload?: {
    peer: string;
    state: "receiving" | "verified";
    size: number;
    chunkSize: number;
    chunks: { index: number; data: string }[];
  };
  steps: { in: JsonMessage; out: JsonMessage[] }[];
  asked: number;
  completed: number;
  stored: { state: string; chunks: number[] } | null;
}
const file = fixture("transfer/scenarios.json") as {
  constants: { tid: string; sha256: string; peer: string };
  cases: Case[];
};
const { constants: K } = file;

describe("transfer receiver scenarios", () => {
  for (const c of file.cases) {
    it(c.name, async () => {
      const store = new MemoryTransferStore();
      if (c.preload) {
        await store.put({
          tid: K.tid,
          peer: c.preload.peer,
          name: "a.zip",
          size: c.preload.size,
          chunkSize: c.preload.chunkSize,
          sha256: K.sha256,
          state: c.preload.state,
          createdAt: 1,
        });
        for (const ch of c.preload.chunks) await store.putChunk(K.tid, ch.index, bytes(ch.data));
      }
      const channel = new FakeChannel();
      let asked = 0;
      let completed = 0;
      new TransferEndpoint({
        channel,
        store,
        peer: K.peer,
        sha256,
        maxSize: c.maxSize,
        onOffer: () => {
          asked++;
          return c.ask;
        },
        onComplete: (t) => {
          completed++;
          expect(hex(t.bytes)).toBe("616263");
        },
      });
      for (const [i, step] of c.steps.entries()) {
        const inMsg = { ...step.in };
        if (inMsg.t === "offer") inMsg.sha256 ??= K.sha256;
        channel.push(fromJson(inMsg, K.tid));
        for (let k = 0; k < 5; k++) await pause();
        const out = channel.take().map((m) => {
          const j = toJson(m);
          if (j.tid === K.tid) delete (j as { tid?: unknown }).tid;
          return j;
        });
        expect(out, `step ${i}`).toEqual(step.out);
      }
      expect(asked).toBe(c.asked);
      expect(completed).toBe(c.completed);
      const rec = await store.get(K.tid);
      if (c.stored === null) expect(rec).toBeNull();
      else {
        expect(rec?.state).toBe(c.stored.state);
        expect(await store.chunkIndexes(K.tid)).toEqual(c.stored.chunks);
      }
    });
  }
});

const record = (tid: string): TransferRecord => ({
  tid,
  peer: "p",
  name: "n",
  size: 4,
  chunkSize: 2,
  sha256: "00".repeat(32),
  state: "receiving",
  createdAt: 5,
});

describe("MemoryTransferStore", () => {
  it("meets the store contract", () => storeContract(() => new MemoryTransferStore()));
  it("meets the shared store contract, reopen included", async () => {
    const failures = await transferStoreContract(
      () => new MemoryTransferStore(),
      (s) => s.reopen(),
    );
    expect(failures).toEqual([]);
  });
  it("shows the same data to a reopened store", async () => {
    const a = new MemoryTransferStore();
    await a.put(record("x"));
    await a.putChunk("x", 0, Uint8Array.of(1));
    const b = a.reopen();
    expect((await b.get("x"))?.tid).toBe("x");
    expect(await b.chunkIndexes("x")).toEqual([0]);
  });
});
