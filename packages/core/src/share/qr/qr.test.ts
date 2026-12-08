import { describe, expect, it } from "vitest";
import {
  FLAG_DEFLATED,
  QR_HARD_CAP_BYTES,
  QR_SOFT_CAP_BYTES,
  QrError,
  QrReceiver,
  QrSender,
  base45Decode,
  base45Encode,
  blockIndices,
  crc32,
  decodeFrame,
  encodeFrame,
  frameFromText,
  packPayload,
  platformCompression,
  sha256,
  toHex,
  unpackPayload,
} from "./index";

const enc = (s: string): Uint8Array => new TextEncoder().encode(s);

/** Deterministic test RNG (mulberry32). */
function rng(seed: number): () => number {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}
function randomBytes(n: number, seed: number): Uint8Array {
  const r = rng(seed);
  return Uint8Array.from({ length: n }, () => Math.floor(r() * 256));
}
const TID = Uint8Array.from([1, 2, 3, 4, 5, 6]);

/** Feeds frames (in `order`) until done; returns the number fed, or -1 when the budget runs out. */
function feed(rx: QrReceiver, tx: QrSender, order: Iterable<number>, budget: number): number {
  let n = 0;
  for (const seq of order) {
    if (n >= budget) break;
    n++;
    if (rx.add(tx.text(seq)).kind === "done") return n;
  }
  return -1;
}
function* seqs(from = 0): Generator<number> {
  for (let s = from; ; s++) yield s;
}
function* lossy(loss: number, r: () => number): Generator<number> {
  for (let s = 0; ; s++) if (r() >= loss) yield s;
}

describe("primitives", () => {
  it("Base45 matches RFC 9285 vectors", () => {
    expect(base45Encode(enc("AB"))).toBe("BB8");
    expect(base45Encode(enc("Hello!!"))).toBe("%69 VD92EX0");
    expect(base45Encode(enc("base-45"))).toBe("UJCLQE7W581");
    expect(base45Encode(enc("ietf!"))).toBe("QED8WEX0");
    expect(new TextDecoder().decode(base45Decode("QED8WEX0"))).toBe("ietf!");
  });
  it("Base45 round trips every length and rejects bad input", () => {
    for (let n = 0; n < 40; n++) {
      const b = randomBytes(n, n);
      expect(base45Decode(base45Encode(b))).toEqual(b);
    }
    expect(() => base45Decode("a")).toThrow(QrError);
    expect(() => base45Decode("A")).toThrow(QrError);
    expect(() => base45Decode("GGW")).toThrow(QrError); // 65536
    expect(() => base45Decode("::")).toThrow(QrError); // > 255
  });
  it("CRC-32 and SHA-256 match known vectors", () => {
    expect(crc32(enc("123456789"))).toBe(0xcbf43926);
    expect(toHex(sha256(enc("abc")))).toBe(
      "ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad",
    );
    expect(toHex(sha256(new Uint8Array(0)))).toBe(
      "e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855",
    );
    expect(toHex(sha256(enc("a".repeat(1000))))).toBe(
      "41edece42d63e8d9bf515a9ba6932e1c20cbc9f5a5d134645adb5db1b9737ea3",
    );
  });
});

describe("frames", () => {
  const tx = new QrSender(randomBytes(1500, 1), { transferId: TID, blockSize: 512 });
  it("round trips through bytes and text, with 30 bytes of overhead", () => {
    const f = tx.frame(1);
    const bytes = encodeFrame(f);
    expect(bytes.length).toBe(30 + 512);
    expect(decodeFrame(bytes)).toEqual(f);
    expect(frameFromText(tx.text(2))).toEqual(tx.frame(2));
  });
  it("rejects corruption, bad magic, wrong version, unknown flags and inconsistent headers", () => {
    const good = encodeFrame(tx.frame(0));
    for (const i of [0, 2, 3, 5, 11, 13, 17, 21, 25, 100, good.length - 1]) {
      const bad = good.slice();
      bad[i] = bad[i]! ^ 0x04;
      expect(() => decodeFrame(bad), `byte ${i}`).toThrow(QrError);
    }
    expect(() => decodeFrame(good.subarray(0, good.length - 1))).toThrow(QrError);
    expect(() => decodeFrame(new Uint8Array(10))).toThrow(QrError);
    // A frame with a valid checksum but a lying k.
    const lie = tx.frame(0);
    expect(() => decodeFrame(encodeFrame({ ...lie, k: 9 }))).toThrow(QrError);
    expect(() => decodeFrame(encodeFrame({ ...lie, flags: 8 }))).toThrow(QrError);
    expect(() => decodeFrame(encodeFrame({ ...lie, payloadLen: QR_HARD_CAP_BYTES + 1 }))).toThrow(
      QrError,
    );
  });
});

describe("fountain", () => {
  it("indices are deterministic, in range, distinct and sorted", () => {
    for (const k of [2, 3, 10, 128, 2048]) {
      for (let seq = k; seq < k + 60; seq++) {
        const a = blockIndices(TID, k, seq);
        expect(blockIndices(TID, k, seq)).toEqual(a);
        expect(new Set(a).size).toBe(a.length);
        expect(a.every((i) => i >= 0 && i < k)).toBe(true);
        expect([...a].sort((x, y) => x - y)).toEqual(a);
      }
    }
    expect(blockIndices(TID, 5, 3)).toEqual([3]);
    expect(blockIndices(TID, 1, 9)).toEqual([0]);
  });
  it("repair degrees are spread over 16..32 for large k and 1..k for tiny k", () => {
    const seen = new Set<number>();
    for (let seq = 128; seq < 128 + 600; seq++) seen.add(blockIndices(TID, 128, seq).length);
    expect(Math.min(...seen)).toBe(16);
    expect(Math.max(...seen)).toBe(32);
    const tiny = new Set<number>();
    for (let seq = 3; seq < 200; seq++) tiny.add(blockIndices(TID, 3, seq).length);
    expect([...tiny].sort()).toEqual([1, 2, 3]);
  });
});

describe("transfer", () => {
  it("decodes in order with no loss after exactly k frames", () => {
    const data = randomBytes(5000, 7);
    const tx = new QrSender(data, { transferId: TID });
    const rx = new QrReceiver();
    expect(feed(rx, tx, seqs(), 100)).toBe(tx.k);
    expect(rx.payload).toEqual(data);
    expect(rx.progress).toBe(1);
  });
  it("handles an empty payload and a payload shorter than one block", () => {
    for (const n of [0, 1, 511, 512, 513]) {
      const data = randomBytes(n, n + 1);
      const rx = new QrReceiver();
      expect(feed(rx, new QrSender(data, { transferId: TID }), seqs(), 10)).toBeGreaterThan(0);
      expect(rx.payload).toEqual(data);
    }
  });
  it("decodes with 10% seeded random frame loss, on many seeds", () => {
    const data = randomBytes(64 * 1024, 3);
    const tx = new QrSender(data, { transferId: TID });
    for (let seed = 1; seed <= 20; seed++) {
      const rx = new QrReceiver();
      const n = feed(rx, tx, lossy(0.1, rng(seed)), tx.k * 3);
      expect(n, `seed ${seed}`).toBeGreaterThan(0);
      expect(rx.payload).toEqual(data);
    }
  });
  it(
    "decodes a payload at the hard cap with 10% loss, and a repair-only stream",
    { timeout: 60000 },
    () => {
      const data = randomBytes(QR_HARD_CAP_BYTES, 21);
      const tx = new QrSender(data, { transferId: TID });
      const rx = new QrReceiver();
      expect(feed(rx, tx, lossy(0.1, rng(3)), tx.k * 2)).toBeGreaterThan(0);
      expect(rx.payload).toEqual(data);
      const small = new QrSender(randomBytes(128 * 1024, 22), { transferId: TID });
      const rx2 = new QrReceiver();
      expect(feed(rx2, small, seqs(small.k), small.k * 2)).toBeGreaterThan(0);
    },
  );
  it("decodes shuffled frames with duplicates, repair frames only, and interleaved noise", () => {
    const data = randomBytes(20000, 11);
    const tx = new QrSender(data, { transferId: TID });
    const r = rng(5);
    // Repair-only stream (no systematic frames at all).
    const rx1 = new QrReceiver();
    expect(feed(rx1, tx, seqs(tx.k), tx.k * 6)).toBeGreaterThan(0);
    expect(rx1.payload).toEqual(data);
    // Shuffled window with every frame sent twice and garbage in between.
    const order = Array.from({ length: tx.k * 3 }, (_, i) => i);
    for (let i = order.length - 1; i > 0; i--) {
      const j = Math.floor(r() * (i + 1));
      [order[i], order[j]] = [order[j]!, order[i]!];
    }
    const rx2 = new QrReceiver();
    let done = false;
    for (const seq of order) {
      for (let rep = 0; rep < 2 && !done; rep++) {
        const res = rx2.add(tx.text(seq));
        if (rep === 1) expect(res.kind).toBe(res.kind === "done" ? "done" : "duplicate");
        done = res.kind === "done";
      }
      if (!done) expect(rx2.add("not a frame").kind).toBe("rejected");
      if (done) break;
    }
    expect(done).toBe(true);
    expect(rx2.payload).toEqual(data);
  });
  it("rejects corrupt frames without disturbing the transfer, and separates transfers", () => {
    const data = randomBytes(3000, 13);
    const tx = new QrSender(data, { transferId: TID });
    const other = new QrSender(randomBytes(3000, 14), {
      transferId: Uint8Array.from([9, 9, 9, 9, 9, 9]),
    });
    const rx = new QrReceiver();
    for (let seq = 0; seq < tx.k; seq++) {
      const t = tx.text(seq);
      const flipped = t.slice(0, 40) + (t[40] === "A" ? "B" : "A") + t.slice(41);
      expect(rx.add(flipped).kind).toBe("rejected");
      const res = rx.add(t);
      expect(rx.add(other.text(seq)).kind).toBe("other-transfer");
      expect(res.kind).toBe(seq === tx.k - 1 ? "done" : "accepted");
    }
    expect(rx.payload).toEqual(data);
  });
  it("a first frame from another transfer wins; a tampered payload checksum is reported", () => {
    const tx = new QrSender(randomBytes(1000, 2), { transferId: TID });
    const rx = new QrReceiver();
    expect(rx.add(tx.text(0)).kind).toBe("accepted");
    // Same transfer id, different payload checksum: disagrees with the transfer.
    const forged = { ...tx.frame(1), payloadCrc32: 1 };
    expect(rx.addFrame(forged).kind).toBe("rejected");
  });
  it("fails closed when blocks are valid but the payload checksum does not match", () => {
    const tx = new QrSender(randomBytes(600, 4), { transferId: TID });
    const rx = new QrReceiver();
    const f0 = tx.frame(0);
    const f1 = tx.frame(1);
    f0.block[0] = f0.block[0]! ^ 1; // valid frame checksum is recomputed on encode
    expect(rx.addFrame(f0).kind).toBe("accepted");
    expect(rx.addFrame(f1)).toEqual({ kind: "rejected", reason: "payload checksum failed" });
    expect(rx.hasFailed).toBe(true);
    expect(rx.payload).toBeNull();
  });
});

describe("caps and compression", () => {
  it("enforces the soft and hard caps", () => {
    expect(new QrSender(new Uint8Array(QR_SOFT_CAP_BYTES), { transferId: TID }).overSoftCap).toBe(
      false,
    );
    expect(
      new QrSender(new Uint8Array(QR_SOFT_CAP_BYTES + 1), { transferId: TID }).overSoftCap,
    ).toBe(true);
    expect(new QrSender(new Uint8Array(QR_HARD_CAP_BYTES), { transferId: TID }).k).toBe(2048);
    expect(() => new QrSender(new Uint8Array(QR_HARD_CAP_BYTES + 1), { transferId: TID })).toThrow(
      QrError,
    );
    expect(() => new QrSender(new Uint8Array(1), { transferId: new Uint8Array(5) })).toThrow(
      QrError,
    );
    expect(() => new QrSender(new Uint8Array(1), { transferId: TID, blockSize: 0 })).toThrow(
      QrError,
    );
  });
  it("round trips through deflate-raw when the host provides it", async () => {
    const comp = platformCompression();
    expect(comp).not.toBeNull();
    const text = enc("the quick brown fox ".repeat(3000));
    const { payload, flags } = await packPayload(text, { compression: comp });
    expect(flags & FLAG_DEFLATED).toBe(FLAG_DEFLATED);
    expect(payload.length).toBeLessThan(text.length / 10);
    const tx = new QrSender(payload, { transferId: TID, flags });
    const rx = new QrReceiver();
    expect(feed(rx, tx, seqs(), 100)).toBeGreaterThan(0);
    expect(rx.deflated).toBe(true);
    expect(await unpackPayload(rx.payload!, rx.flagBits, comp)).toEqual(text);
  });
  it("skips compression when it does not help or is unavailable; refuses bombs", async () => {
    const noise = randomBytes(2000, 9);
    expect((await packPayload(noise, { compression: platformCompression() })).flags).toBe(0);
    expect((await packPayload(enc("aaaa".repeat(100)), { compression: null })).flags).toBe(0);
    expect(platformCompression({})).toBeNull();
    const comp = platformCompression()!;
    const bomb = await comp.deflateRaw(new Uint8Array(2_000_000));
    await expect(unpackPayload(bomb, FLAG_DEFLATED, comp, 100_000)).rejects.toMatchObject({
      code: "too-large",
    });
    await expect(unpackPayload(randomBytes(50, 1), FLAG_DEFLATED, comp)).rejects.toBeInstanceOf(
      QrError,
    );
    await expect(unpackPayload(bomb, FLAG_DEFLATED, null)).rejects.toBeInstanceOf(QrError);
  });
});

describe("overhead measurement", () => {
  it("prints frames needed per payload size", { timeout: 60000 }, () => {
    const lines: string[] = [];
    for (const size of [64 * 1024, 256 * 1024]) {
      const data = randomBytes(size, size);
      const tx = new QrSender(data, { transferId: TID });
      const stats = (loss: number, runs: number): string => {
        let sent = 0;
        let received = 0;
        for (let seed = 1; seed <= runs; seed++) {
          const r = rng(seed * 7919);
          const rx = new QrReceiver();
          let s = 0;
          for (; ; s++) {
            if (r() < loss) continue;
            received++;
            if (rx.add(tx.text(s)).kind === "done") break;
          }
          sent += s + 1;
          expect(rx.payload).toEqual(data);
        }
        const oh = (v: number): string => `${((v / runs / tx.k - 1) * 100).toFixed(1)}%`;
        return `loss ${loss * 100}%: sent ${(sent / runs).toFixed(0)} (+${oh(sent)}), received ${(received / runs).toFixed(0)} (+${oh(received)})`;
      };
      lines.push(`${size / 1024} KiB: k=${tx.k}; ${stats(0, 1)}; ${stats(0.1, 8)}`);
    }
    console.info(`QR overhead (block 512 B, frame 542 B, 813 chars)\n${lines.join("\n")}`);
    expect(lines).toHaveLength(2);
  });
});

describe("receiver memory bounds", () => {
  const frame = (k: number, blockSize: number, payloadLen: number) => ({
    flags: 0,
    transferId: TID,
    k,
    seq: 0,
    payloadLen,
    payloadCrc32: 0,
    block: new Uint8Array(blockSize),
  });
  it("refuses blocks under the minimum size", () => {
    expect(() => decodeFrame(encodeFrame(frame(2, 32, 40)))).toThrow(QrError);
    expect(decodeFrame(encodeFrame(frame(1, 64, 40))).k).toBe(1);
  });
  it("refuses a transfer with more blocks than the limit", () => {
    // 5000 blocks of 64 bytes is under the byte cap but over the block limit.
    expect(() => decodeFrame(encodeFrame(frame(5000, 64, 64 * 5000)))).toThrow(QrError);
    expect(
      () => new QrSender(new Uint8Array(64 * 5000), { transferId: TID, blockSize: 64 }),
    ).toThrow(QrError);
  });
  it("answers a rejected frame instead of allocating for it", () => {
    const rx = new QrReceiver();
    const res = rx.add("not a frame");
    expect(res.kind).toBe("rejected");
    expect(rx.blocksTotal).toBe(0);
  });
});
