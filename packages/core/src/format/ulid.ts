// ULID generation and validation (FORMAT.md §4, https://github.com/ulid/spec).
// Monotonic within one generator. Randomness comes from an injectable source;
// the default uses Web Crypto `crypto.getRandomValues`, looked up on first use.
// Pure TypeScript: no DOM, Node or Electron imports.

import { ULID_LENGTH, ULID_PATTERN } from "./constants";
import type { Ulid } from "./types";

/** Crockford base32 alphabet used by ULIDs. */
export const ULID_ALPHABET = "0123456789ABCDEFGHJKMNPQRSTVWXYZ";

const TIME_LENGTH = 10;
const RANDOM_LENGTH = ULID_LENGTH - TIME_LENGTH;
/** Largest timestamp a ULID can hold: 2^48 - 1 ms. */
export const ULID_MAX_TIME = 2 ** 48 - 1;

/** Fills `bytes` with cryptographically strong random values. */
export type RandomSource = (bytes: Uint8Array) => void;

export interface UlidGeneratorOptions {
  /** Random source; default: `globalThis.crypto.getRandomValues`. */
  readonly random?: RandomSource;
  /** Clock in Unix milliseconds; default: `Date.now`. */
  readonly now?: () => number;
}

/** Generates a ULID; `time` (Unix ms) overrides the clock. */
export type UlidGenerator = (time?: number) => Ulid;

interface WebCryptoLike {
  getRandomValues(array: Uint8Array): Uint8Array;
}

function defaultRandom(bytes: Uint8Array): void {
  const c = (globalThis as { crypto?: Partial<WebCryptoLike> }).crypto;
  if (!c || typeof c.getRandomValues !== "function") {
    throw new Error("No crypto.getRandomValues available; pass a random source");
  }
  c.getRandomValues(bytes);
}

/** True when `value` is a ULID string (case-insensitive, first char 0-7). */
export function isUlid(value: unknown): value is Ulid {
  return typeof value === "string" && ULID_PATTERN.test(value);
}

/** Compares two ids case-insensitively (§4). */
export function sameUlid(a: string, b: string): boolean {
  return a.toUpperCase() === b.toUpperCase();
}

/** The timestamp (Unix ms) stored in a ULID. Throws for a non-ULID. */
export function ulidTime(id: string): number {
  if (!isUlid(id)) throw new Error("Not a ULID");
  let t = 0;
  for (const ch of id.slice(0, TIME_LENGTH).toUpperCase()) t = t * 32 + ULID_ALPHABET.indexOf(ch);
  return t;
}

function encodeTime(time: number): string {
  let out = "";
  for (let i = 0; i < TIME_LENGTH; i++) {
    out = ULID_ALPHABET[time % 32] + out;
    time = Math.floor(time / 32);
  }
  return out;
}

/**
 * Creates a monotonic ULID generator. Within the same millisecond (or when the
 * clock goes backwards) the previous random part is incremented by one, so ids
 * from one generator are strictly increasing. Throws on random-part overflow
 * (2^80 ids in one millisecond) and on timestamps outside 0..2^48-1.
 */
export function createUlidGenerator(options: UlidGeneratorOptions = {}): UlidGenerator {
  const random = options.random ?? defaultRandom;
  const now = options.now ?? (() => Date.now());
  let lastTime = -1;
  let lastRandom: number[] = [];

  return (time?: number): Ulid => {
    const t = time ?? now();
    if (!Number.isInteger(t) || t < 0 || t > ULID_MAX_TIME) {
      throw new RangeError("ULID time must be an integer in 0..2^48-1");
    }
    if (t <= lastTime) {
      let i = RANDOM_LENGTH - 1;
      while (i >= 0 && lastRandom[i] === 31) {
        lastRandom[i] = 0;
        i--;
      }
      if (i < 0) throw new Error("ULID random part overflow");
      lastRandom[i] = (lastRandom[i] as number) + 1;
    } else {
      const bytes = new Uint8Array(RANDOM_LENGTH);
      random(bytes);
      // 256 is a multiple of 32, so the low 5 bits of a uniform byte are uniform.
      lastRandom = Array.from(bytes, (b) => b & 31);
      lastTime = t;
    }
    return (encodeTime(lastTime) + lastRandom.map((v) => ULID_ALPHABET[v]).join("")) as Ulid;
  };
}

/** Shared default generator (Web Crypto random, `Date.now`). */
export const ulid: UlidGenerator = createUlidGenerator();
