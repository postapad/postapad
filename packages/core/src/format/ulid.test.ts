import { describe, expect, it } from "vitest";
import { ULID_PATTERN } from "./constants";
import {
  ULID_ALPHABET,
  ULID_MAX_TIME,
  createUlidGenerator,
  isUlid,
  sameUlid,
  ulid,
  ulidTime,
} from "./ulid";

const zeros = (bytes: Uint8Array) => bytes.fill(0);
const ones = (bytes: Uint8Array) => bytes.fill(0xff);

describe("ULID (§4)", () => {
  it("encodes time and random part in Crockford base32, upper case", () => {
    const gen = createUlidGenerator({ random: zeros });
    expect(gen(0)).toBe("00000000000000000000000000");
    expect(gen(ULID_MAX_TIME + 0)).toBe("7ZZZZZZZZZ0000000000000000");
    const id = createUlidGenerator({ random: (b) => b.fill(31) })(1_469_918_176_385);
    expect(id).toBe("01ARYZ6S41ZZZZZZZZZZZZZZZZ");
    expect(ulidTime(id)).toBe(1_469_918_176_385);
  });

  it("is monotonic within a millisecond and when the clock goes back", () => {
    let t = 1000;
    const gen = createUlidGenerator({ random: zeros, now: () => t });
    const a = gen();
    const b = gen();
    t = 999;
    const c = gen();
    expect(a.endsWith("0000000000000000")).toBe(true);
    expect(b.endsWith("0000000000000001")).toBe(true);
    expect(c.endsWith("0000000000000002")).toBe(true);
    expect(ulidTime(c)).toBe(1000);
    t = 1001;
    const d = gen();
    expect(ulidTime(d)).toBe(1001);
    expect([a, b, c, d]).toEqual([a, b, c, d].slice().sort());
  });

  it("carries when incrementing and throws on overflow", () => {
    const gen = createUlidGenerator({ random: ones });
    const a = gen(5);
    expect(a.slice(10)).toBe("ZZZZZZZZZZZZZZZZ");
    expect(() => gen(5)).toThrow(/overflow/);
    const g2 = createUlidGenerator({ random: (b) => b.fill(0).fill(31, 15) });
    g2(5);
    expect(g2(5).slice(10)).toBe("0000000000000010");
  });

  it("rejects bad timestamps", () => {
    const gen = createUlidGenerator({ random: zeros });
    expect(() => gen(-1)).toThrow(RangeError);
    expect(() => gen(ULID_MAX_TIME + 1)).toThrow(RangeError);
    expect(() => gen(1.5)).toThrow(RangeError);
  });

  it("uses Web Crypto by default and produces valid, distinct ids", () => {
    const ids = new Set<string>();
    for (let i = 0; i < 1000; i++) ids.add(ulid());
    expect(ids.size).toBe(1000);
    for (const id of ids) expect(ULID_PATTERN.test(id)).toBe(true);
    const sorted = [...ids];
    expect(sorted).toEqual([...ids].sort());
  });

  it("uses the injected random source uniformly over the alphabet", () => {
    let seed = 1;
    const gen = createUlidGenerator({
      random: (b) => {
        for (let i = 0; i < b.length; i++) {
          seed = (seed * 1103515245 + 12345) >>> 0;
          b[i] = seed >>> 24;
        }
      },
    });
    const seen = new Set<string>();
    for (let i = 0; i < 200; i++) for (const ch of gen(i).slice(10)) seen.add(ch);
    expect([...seen].sort().join("")).toBe(ULID_ALPHABET);
  });

  it("validates and compares case-insensitively", () => {
    expect(isUlid("01JFD3Q8ZK7W2N5V9XGMRT4B6C")).toBe(true);
    expect(isUlid("01jfd3q8zk7w2n5v9xgmrt4b6c")).toBe(true);
    expect(isUlid("81JFD3Q8ZK7W2N5V9XGMRT4B6C")).toBe(false);
    expect(isUlid("01JFD3Q8ZK7W2N5V9XGMRT4B6I")).toBe(false);
    expect(isUlid(42)).toBe(false);
    expect(sameUlid("01JFD3Q8ZK7W2N5V9XGMRT4B6C", "01jfd3q8zk7w2n5v9xgmrt4b6c")).toBe(true);
    expect(() => ulidTime("nope")).toThrow();
  });
});
