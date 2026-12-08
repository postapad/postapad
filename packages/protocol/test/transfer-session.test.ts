// Transfers over real sessions on memory links (WebAssembly crypto): a plain transfer, refusals, lossy
// and reordering links, a reload of the receiver in the middle, a damaged chunk and cancelling.
import { describe, expect, it } from "vitest";
import {
  type CompletedTransfer,
  type MemoryLinkPair,
  MemoryTransferStore,
  PeerSession,
  type TransferErrorCode,
  TransferEndpoint,
  TransferError,
  type TransferEndpointOptions,
  type TransferRecord,
  TRANSFER_CHANNEL,
  encodeTransferMessage,
  isInitiator,
  memoryLinkPair,
  pairedHandshakes,
} from "../src";
import { ManualClock, crypto, hex } from "./session-helpers";
import { pause, randomBytes, sha256 } from "./transfer-helpers";

let sidCounter = 100;
const freshSid = (): Uint8Array => {
  sidCounter++;
  const sid = new Uint8Array(16);
  sid[0] = sidCounter & 0xff;
  sid[1] = sidCounter >> 8;
  return sid;
};

/** Two devices with their keys; `session(side)` makes a fresh PeerSession, as a restart does. */
function devices() {
  const c = crypto();
  const clock = new ManualClock();
  const ka = c.generatePrivateKey();
  const kb = c.generatePrivateKey();
  const pa = c.publicKey(ka);
  const pb = c.publicKey(kb);
  const aInit = isInitiator(pa, pb);
  const session = (side: "a" | "b") =>
    new PeerSession({
      initiator: side === "a" ? aInit : !aInit,
      handshake: side === "a" ? pairedHandshakes(c, ka, pb) : pairedHandshakes(c, kb, pa),
      crypto: c,
      clock,
      sessionId: freshSid(),
    });
  return { clock, session };
}

function connect(a: PeerSession, b: PeerSession): MemoryLinkPair {
  const pair = memoryLinkPair();
  a.attach(pair.a);
  b.attach(pair.b);
  return pair;
}

/** Runs links and promise chains until `done()` holds. */
async function drive(
  clock: ManualClock,
  links: () => MemoryLinkPair[],
  done: () => boolean,
  options: { chaos?: (link: MemoryLinkPair) => void; max?: number } = {},
): Promise<void> {
  for (let i = 0; i < (options.max ?? 4000); i++) {
    if (done()) return;
    for (const l of links()) {
      options.chaos?.(l);
      l.flush();
    }
    await pause();
    if (i % 4 === 3) clock.advance(250);
  }
  throw new Error("transfer did not finish");
}

function seeded(seed: number): () => number {
  let x = seed >>> 0;
  return () => {
    x = (Math.imul(x, 1664525) + 1013904223) >>> 0;
    return x / 4294967296;
  };
}

/** Loses a fifth of the frames, repeats a tenth and shuffles the rest. */
function chaos(seed: number): (link: MemoryLinkPair) => void {
  const rnd = seeded(seed);
  return (link) => {
    const out: typeof link.queue = [];
    for (const f of link.queue.splice(0)) {
      const r = rnd();
      if (r < 0.2) continue;
      out.push(f);
      if (r > 0.9) out.push(f);
    }
    for (let i = out.length - 1; i > 0; i--) {
      const j = Math.floor(rnd() * (i + 1));
      [out[i], out[j]] = [out[j]!, out[i]!];
    }
    link.queue.push(...out);
  };
}

class CountingStore extends MemoryTransferStore {
  puts = 0;
  constructor(
    private readonly data: {
      records: Map<string, TransferRecord>;
      chunks: Map<string, Map<number, Uint8Array>>;
    },
  ) {
    super(data.records, data.chunks);
  }
  override putChunk(tid: string, index: number, bytes: Uint8Array): Promise<void> {
    this.puts++;
    return super.putChunk(tid, index, bytes);
  }
  reopenCounting(): CountingStore {
    return new CountingStore(this.data);
  }
}
const newStore = () => new CountingStore({ records: new Map(), chunks: new Map() });

interface Side {
  session: PeerSession;
  endpoint: TransferEndpoint;
  completed: CompletedTransfer[];
  failed: { tid: string; code: TransferErrorCode }[];
  asked: string[];
}

function endpointOn(
  session: PeerSession,
  store: CountingStore,
  extra: Partial<TransferEndpointOptions> = {},
  accept = true,
): Side {
  const side: Side = {
    session,
    endpoint: undefined as never,
    completed: [],
    failed: [],
    asked: [],
  };
  side.endpoint = new TransferEndpoint({
    channel: session.channel(TRANSFER_CHANNEL),
    store,
    peer: "peer",
    sha256,
    window: 4,
    onOffer: (o) => {
      side.asked.push(o.tid);
      return accept;
    },
    onComplete: (t) => {
      side.completed.push(t);
    },
    onFailed: (f) => side.failed.push(f),
    ...extra,
  });
  return side;
}

const NAME = "share.zip";

describe("transfer over sessions", () => {
  it("sends a bundle in chunks and hands it on only after the hash matched", async () => {
    const { clock, session } = devices();
    const a = session("a");
    const b = session("b");
    const link = connect(a, b);
    const data = randomBytes(40_000, 1);
    const sender = endpointOn(a, newStore());
    const progress: number[] = [];
    const receiver = endpointOn(b, newStore(), {
      onProgress: (p) => p.direction === "receive" && progress.push(p.done),
    });
    const t = await sender.endpoint.send(data, { name: NAME, chunkSize: 1000 });
    let finished = false;
    void t.done.then(() => (finished = true));
    await drive(
      clock,
      () => [link],
      () => finished && receiver.completed.length === 1,
    );
    expect(hex(receiver.completed[0]!.bytes)).toBe(hex(data));
    expect(receiver.completed[0]!.name).toBe(NAME);
    expect(receiver.asked).toEqual([t.tid]);
    expect(progress.at(-1)).toBe(40);
    // The verified record stays until the import took it.
    expect((await receiver.endpoint.pending()).map((r) => r.state)).toEqual(["verified"]);
    await receiver.endpoint.release(t.tid);
    expect(await receiver.endpoint.pending()).toEqual([]);
  });

  it("reports a refusal to the sender and stores nothing", async () => {
    const { clock, session } = devices();
    const a = session("a");
    const b = session("b");
    const link = connect(a, b);
    const sender = endpointOn(a, newStore());
    const store = newStore();
    const receiver = endpointOn(b, store, {}, false);
    const t = await sender.endpoint.send(randomBytes(3000, 2), { name: NAME, chunkSize: 1000 });
    const result = t.done.then(
      () => "ok",
      (e: unknown) => (e as TransferError).code,
    );
    let code = "";
    void result.then((c) => (code = c));
    await drive(
      clock,
      () => [link],
      () => code !== "",
    );
    expect(code).toBe("declined");
    expect(await receiver.endpoint.pending()).toEqual([]);
    expect(store.puts).toBe(0);
  });

  it("refuses an offer above the size limit", async () => {
    const { clock, session } = devices();
    const a = session("a");
    const b = session("b");
    const link = connect(a, b);
    const sender = endpointOn(a, newStore());
    const receiver = endpointOn(b, newStore(), { maxSize: 1000 });
    const t = await sender.endpoint.send(randomBytes(3000, 3), { name: NAME });
    let code = "";
    t.done.catch((e: unknown) => (code = (e as TransferError).code));
    await drive(
      clock,
      () => [link],
      () => code !== "",
    );
    expect(code).toBe("rejected");
    expect(receiver.asked).toEqual([]);
  });

  for (const seed of [1, 2, 3, 42]) {
    it(`delivers intact bytes over a lossy, repeating, reordering link (seed ${seed})`, async () => {
      const { clock, session } = devices();
      const a = session("a");
      const b = session("b");
      const link = connect(a, b);
      const data = randomBytes(60_000, seed);
      const sender = endpointOn(a, newStore());
      const receiver = endpointOn(b, newStore());
      const t = await sender.endpoint.send(data, { name: NAME, chunkSize: 1500 });
      let finished = false;
      void t.done.then(() => (finished = true));
      await drive(
        clock,
        () => [link],
        () => finished && receiver.completed.length === 1,
        { chaos: chaos(seed), max: 20000 },
      );
      expect(hex(receiver.completed[0]!.bytes)).toBe(hex(data));
      expect(receiver.completed).toHaveLength(1);
    });
  }

  it("resumes after the receiver reloaded in the middle and sends only what is missing", async () => {
    const { clock, session } = devices();
    const data = randomBytes(40_000, 7);
    const count = 40;
    const store1 = newStore();
    let a = session("a");
    let b = session("b");
    let link = connect(a, b);
    const sender1 = endpointOn(a, newStore());
    const receiver1 = endpointOn(b, store1);
    const t1 = await sender1.endpoint.send(data, { name: NAME, chunkSize: 1000 });
    const failed1 = t1.done.then(
      () => "ok",
      (e: unknown) => (e as TransferError).code,
    );
    await drive(
      clock,
      () => [link],
      () => store1.puts >= 10,
    );
    expect(store1.puts).toBeLessThan(count);

    // The receiver's page reloads: its session is gone, its store survives. The sender notices the
    // new session id and ends the old session; its send fails and can be repeated.
    b.close();
    link.cut();
    sender1.endpoint.close();
    receiver1.endpoint.close();
    expect(await failed1).toBe("session-closed");
    for (let i = 0; i < 10; i++) await pause(); // writes already queued finish
    const held = (await store1.chunkIndexes(t1.tid)).length;
    expect(held).toBeGreaterThanOrEqual(10);

    // New sessions on both sides, the store reopened; the sender offers the same bytes again.
    a = session("a");
    b = session("b");
    link = connect(a, b);
    const store2 = store1.reopenCounting();
    const sender2 = endpointOn(a, newStore());
    const receiver2 = endpointOn(b, store2, {}, false); // would decline: a resume is not asked about
    const t2 = await sender2.endpoint.send(data, { name: NAME, chunkSize: 1000 });
    expect(t2.tid).toBe(t1.tid);
    let finished = false;
    void t2.done.then(() => (finished = true));
    await drive(
      clock,
      () => [link],
      () => finished && receiver2.completed.length === 1,
    );
    expect(receiver2.asked).toEqual([]);
    expect(store2.puts).toBe(count - held);
    expect(hex(receiver2.completed[0]!.bytes)).toBe(hex(data));
  });

  it("drops a transfer whose bytes differ from the offered hash and tells the sender", async () => {
    const { clock, session } = devices();
    const a = session("a");
    const b = session("b");
    const link = connect(a, b);
    const data = randomBytes(20_000, 9);
    const store = newStore();
    const sender = endpointOn(a, newStore());
    const receiver = endpointOn(b, store);
    const t = await sender.endpoint.send(data, { name: NAME, chunkSize: 1000 });
    let code = "";
    t.done.catch((e: unknown) => (code = (e as TransferError).code));
    // Damage chunk 2 in the store as soon as it is there (the transfer is still running).
    const damaged = new Uint8Array(1000).fill(1);
    await drive(
      clock,
      () => [link],
      () => store.puts >= 6 || code !== "",
    );
    await store.putChunk(t.tid, 2, damaged);
    await drive(
      clock,
      () => [link],
      () => code !== "",
    );
    expect(code).toBe("hash-mismatch");
    expect(receiver.completed).toEqual([]);
    expect(receiver.failed).toEqual([{ tid: t.tid, code: "hash-mismatch" }]);
    expect(await receiver.endpoint.pending()).toEqual([]);
  });

  it("ignores a chunk of the wrong length", async () => {
    const { clock, session } = devices();
    const a = session("a");
    const b = session("b");
    const link = connect(a, b);
    const store = newStore();
    const sender = endpointOn(a, newStore());
    endpointOn(b, store);
    const data = randomBytes(2500, 11);
    const t = await sender.endpoint.send(data, { name: NAME, chunkSize: 1000 });
    await drive(
      clock,
      () => [link],
      () => store.puts >= 1,
    );
    const tid = Uint8Array.from(t.tid.match(/../g)!, (x) => Number.parseInt(x, 16));
    // Chunk 1 must be 1000 bytes long; 999 is dropped (an accepted chunk is never replaced).
    void a
      .channel(TRANSFER_CHANNEL)
      .send(encodeTransferMessage({ t: "chunk", tid, index: 1, data: new Uint8Array(999) }), {
        id: "bad.1",
      })
      .catch(() => undefined);
    let finished = false;
    void t.done.then(() => (finished = true));
    await drive(
      clock,
      () => [link],
      () => finished,
    );
    const lengths = (await store.readChunks(t.tid)).map((c) => c.length);
    expect(lengths).toEqual([1000, 1000, 500]);
  });

  it("deletes the partial when the sender cancels, and the receiver can cancel too", async () => {
    const { clock, session } = devices();
    const a = session("a");
    const b = session("b");
    const link = connect(a, b);
    const store = newStore();
    const sender = endpointOn(a, newStore());
    const receiver = endpointOn(b, store);
    const t = await sender.endpoint.send(randomBytes(30_000, 13), { name: NAME, chunkSize: 1000 });
    let code = "";
    t.done.catch((e: unknown) => (code = (e as TransferError).code));
    await drive(
      clock,
      () => [link],
      () => store.puts >= 5,
    );
    t.cancel();
    await drive(
      clock,
      () => [link],
      () => receiver.failed.length === 1 && code !== "",
    );
    expect(code).toBe("canceled");
    expect(receiver.failed[0]!.code).toBe("canceled");
    expect(await receiver.endpoint.pending()).toEqual([]);

    // Receiver side: cancel() drops the partial and the sender's send fails. Count only this
    // transfer's chunks: the first one's chunks that were in flight at its cancel were stored too.
    const putsBefore = store.puts;
    const t2 = await sender.endpoint.send(randomBytes(30_000, 14), { name: NAME, chunkSize: 1000 });
    let code2 = "";
    t2.done.catch((e: unknown) => (code2 = (e as TransferError).code));
    await drive(
      clock,
      () => [link],
      () => store.puts >= putsBefore + 3,
    );
    await receiver.endpoint.cancel(t2.tid);
    await drive(
      clock,
      () => [link],
      () => code2 !== "",
    );
    expect(code2).toBe("canceled");
    expect(await receiver.endpoint.pending()).toEqual([]);
  });

  it("fails running sends with session-closed when closed", async () => {
    const { session } = devices();
    const a = session("a");
    const sender = endpointOn(a, newStore());
    const t = await sender.endpoint.send(randomBytes(3000, 15), { name: NAME, chunkSize: 1000 });
    sender.endpoint.close();
    await expect(t.done).rejects.toMatchObject({ code: "session-closed" });
  });
});
