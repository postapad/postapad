// Pins the QR frame codec to fixtures/share/qr/vectors.json (shared with other implementations).
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import {
  QrReceiver,
  QrSender,
  Xoshiro128,
  blockIndices,
  fromHex,
  seedFor,
  sha256,
  toHex,
} from "../packages/core/src/share/qr/index";

const enc = (s: string): Uint8Array => new TextEncoder().encode(s);
const FIX = new URL("../fixtures/share/qr/", import.meta.url);
const TID = Uint8Array.from([1, 2, 3, 4, 5, 6]);

/** Deterministic test bytes (mulberry32). */
function randomBytes(n: number, seed: number): Uint8Array {
  let a = seed >>> 0;
  return Uint8Array.from({ length: n }, () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return Math.floor(((t ^ (t >>> 14)) >>> 0) / 16777216);
  });
}

describe("QR vectors", () => {
  const payload = fromHex(toHex(randomBytes(1300, 42)));
  const sender = new QrSender(payload, { transferId: TID, blockSize: 512, flags: 0 });
  const rngSeed = seedFor(TID, 77);
  const x = new Xoshiro128(rngSeed);
  const vectors = {
    comment:
      "Language-neutral vectors for the QR frame codec. Hex strings are lowercase. Regenerate with UPDATE_FIXTURES=1.",
    base45: [
      { hex: toHex(enc("AB")), text: "BB8" },
      { hex: toHex(enc("Hello!!")), text: "%69 VD92EX0" },
      { hex: toHex(enc("ietf!")), text: "QED8WEX0" },
    ],
    crc32: [{ hex: toHex(enc("123456789")), crc32: 0xcbf43926 }],
    sha256: [{ hex: toHex(enc("abc")), digest: toHex(sha256(enc("abc"))) }],
    rng: {
      seedFromTransferIdHex: toHex(TID),
      seq: 77,
      seedHex: toHex(rngSeed),
      first8: Array.from({ length: 8 }, () => x.next()),
    },
    indices: [3, 16, 128].flatMap((k) =>
      [k, k + 1, k + 2, k + 30].map((seq) => ({
        transferIdHex: toHex(TID),
        k,
        seq,
        indices: blockIndices(TID, k, seq),
      })),
    ),
    transfer: {
      transferIdHex: toHex(TID),
      flags: 0,
      blockSize: 512,
      payloadHex: toHex(payload),
      k: sender.k,
      frames: Array.from({ length: sender.k + 3 }, (_, seq) => ({ seq, text: sender.text(seq) })),
    },
  };
  it("matches the committed vectors", () => {
    const file = new URL("vectors.json", FIX);
    const json = `${JSON.stringify(vectors, null, 2)}\n`;
    if (process.env.UPDATE_FIXTURES && !existsSync(file)) {
      mkdirSync(FIX, { recursive: true });
      writeFileSync(file, json);
    }
    expect(readFileSync(file, "utf8")).toBe(json);
  });
  it("the committed frames decode to the committed payload", () => {
    const v = JSON.parse(readFileSync(new URL("vectors.json", FIX), "utf8")) as typeof vectors;
    const rx = new QrReceiver();
    // Repair frames only plus the last source block would also work; here: all but block 0, then the first repair frame.
    for (const f of v.transfer.frames.slice(1)) rx.add(f.text);
    expect(toHex(rx.payload!)).toBe(v.transfer.payloadHex);
  });
});
