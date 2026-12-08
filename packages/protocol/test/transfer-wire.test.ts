// The transfer wire format against fixtures/transfer/wire.json, plus the geometry and range helpers.
import { createHash } from "node:crypto";
import { describe, expect, it } from "vitest";
import {
  CHUNK_DATA_MAX,
  type ChunkRange,
  TransferWireError,
  chunkCount,
  chunkLength,
  decodeTransferMessage,
  encodeTransferMessage,
  missingIndexes,
  toRanges,
  validGeometry,
} from "../src";
import { bytes, fixture, hex } from "./session-helpers";
import { type JsonMessage, fromJson, toJson } from "./transfer-helpers";

interface Wire {
  limits: Record<string, number>;
  good: { name: string; msg: JsonMessage; hex: string; zeros?: number }[];
  bad: { name: string; hex: string; zeros?: number; error: string }[];
  geometry: {
    size: number;
    chunkSize: number;
    valid: boolean;
    count?: number;
    lengths?: number[];
  }[];
  ranges: { indexes: number[]; ranges: [number, number][] }[];
  missing: { count: number; have: [number, number][]; missing: number[] }[];
  ids: { data: string; sha256: string; tid: string }[];
}
const wire = fixture("transfer/wire.json") as Wire;
const withZeros = (h: string, zeros = 0): Uint8Array => {
  const b = bytes(h);
  const out = new Uint8Array(b.length + zeros);
  out.set(b);
  return out;
};

describe("transfer wire", () => {
  it("has the limits the fixtures state", () => {
    expect(CHUNK_DATA_MAX).toBe(wire.limits.chunkDataMax);
  });

  for (const c of wire.good) {
    it(`encodes and decodes ${c.name}`, () => {
      const msg = fromJson(c.msg, c.msg.tid as string);
      if (c.zeros && msg.t === "chunk") {
        const data = new Uint8Array(msg.data.length + c.zeros);
        data.set(msg.data);
        msg.data = data;
      }
      const raw = withZeros(c.hex, c.zeros);
      expect(hex(encodeTransferMessage(msg))).toBe(hex(raw));
      const back = decodeTransferMessage(raw);
      if (c.zeros) expect(back.t).toBe("chunk");
      else expect(toJson(back)).toEqual(c.msg);
    });
  }

  for (const c of wire.bad) {
    it(`rejects ${c.name} with ${c.error}`, () => {
      let code = "";
      try {
        decodeTransferMessage(withZeros(c.hex, c.zeros));
      } catch (e) {
        code = e instanceof TransferWireError ? e.code : String(e);
      }
      expect(code).toBe(c.error);
    });
  }

  it("keeps geometry rules", () => {
    for (const g of wire.geometry) {
      expect(validGeometry(g.size, g.chunkSize)).toBe(g.valid);
      if (g.valid && g.count !== undefined) expect(chunkCount(g.size, g.chunkSize)).toBe(g.count);
      if (g.lengths)
        expect(g.lengths.map((_, i) => chunkLength(g.size, g.chunkSize, i))).toEqual(g.lengths);
    }
  });

  it("builds canonical ranges and finds what is missing", () => {
    for (const r of wire.ranges)
      expect(toRanges(r.indexes).map((x): [number, number] => [x.start, x.end])).toEqual(r.ranges);
    for (const m of wire.missing) {
      const have: ChunkRange[] = m.have.map(([start, end]) => ({ start, end }));
      expect(missingIndexes(m.count, have)).toEqual(m.missing);
    }
  });

  it("derives the transfer id from the SHA-256", () => {
    for (const i of wire.ids) {
      const sha = createHash("sha256").update(Buffer.from(i.data, "hex")).digest("hex");
      expect(sha).toBe(i.sha256);
      expect(sha.slice(0, 32)).toBe(i.tid);
    }
  });

  it("refuses to encode what it would not decode", () => {
    const tid = new Uint8Array(16);
    expect(() =>
      encodeTransferMessage({ t: "chunk", tid, index: 0, data: new Uint8Array(0) }),
    ).toThrow(TransferWireError);
    expect(() =>
      encodeTransferMessage({
        t: "chunk",
        tid,
        index: 0,
        data: new Uint8Array(CHUNK_DATA_MAX + 1),
      }),
    ).toThrow(TransferWireError);
    expect(() =>
      encodeTransferMessage({
        t: "accept",
        tid,
        have: [
          { start: 0, end: 2 },
          { start: 2, end: 3 },
        ],
      }),
    ).toThrow(TransferWireError);
    expect(() => encodeTransferMessage({ t: "done", tid, status: 7 })).toThrow(TransferWireError);
  });
});
