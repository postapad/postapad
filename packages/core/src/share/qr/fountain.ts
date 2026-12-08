// Systematic LT fountain code. seq < k is source block seq; seq >= k is the XOR of a pseudo-random set of source
// blocks derived only from (transferId, seq, k), so every implementation computes the same set.
//
// Cross-language determinism: integer arithmetic only. The random stream is xoshiro128** seeded from
// SHA-256(transferId || seq as u32 BE); degree d = lo + next() % (hi - lo + 1) with hi = min(k, 32), lo = max(1, hi / 2);
// then d indices by a partial Fisher-Yates where j = i + next() % (k - i).
import { sha256 } from "./hash";

export class Xoshiro128 {
  private s0: number;
  private s1: number;
  private s2: number;
  private s3: number;
  constructor(seed16: Uint8Array) {
    const v = new DataView(seed16.buffer, seed16.byteOffset, 16);
    this.s0 = v.getUint32(0);
    this.s1 = v.getUint32(4);
    this.s2 = v.getUint32(8);
    this.s3 = v.getUint32(12);
    if ((this.s0 | this.s1 | this.s2 | this.s3) === 0) this.s0 = 1;
  }
  /** Next unsigned 32-bit value (xoshiro128**). */
  next(): number {
    const rotl = (x: number, k: number): number => ((x << k) | (x >>> (32 - k))) >>> 0;
    const result = Math.imul(rotl(Math.imul(this.s1, 5) >>> 0, 7), 9) >>> 0;
    const t = (this.s1 << 9) >>> 0;
    this.s2 = (this.s2 ^ this.s0) >>> 0;
    this.s3 = (this.s3 ^ this.s1) >>> 0;
    this.s1 = (this.s1 ^ this.s2) >>> 0;
    this.s0 = (this.s0 ^ this.s3) >>> 0;
    this.s2 = (this.s2 ^ t) >>> 0;
    this.s3 = rotl(this.s3, 11);
    return result;
  }
}

export function seedFor(transferId: Uint8Array, seq: number): Uint8Array {
  const buf = new Uint8Array(transferId.length + 4);
  buf.set(transferId);
  new DataView(buf.buffer).setUint32(transferId.length, seq);
  return sha256(buf).subarray(0, 16);
}

/** Repair degree range. The decoder is a GF(2) eliminator, so dense-ish repair frames (each very likely to touch a lost block) beat a soliton shape. */
export const REPAIR_DEGREE_MAX = 32;

/** Sorted source block indices combined into repair frame `seq` (seq >= k). For seq < k returns [seq]. */
export function blockIndices(transferId: Uint8Array, k: number, seq: number): number[] {
  if (seq < k) return [seq];
  if (k === 1) return [0];
  const rng = new Xoshiro128(seedFor(transferId, seq));
  const hi = Math.min(k, REPAIR_DEGREE_MAX);
  const lo = Math.max(1, Math.floor(hi / 2));
  const d = lo + (rng.next() % (hi - lo + 1));
  // Partial Fisher-Yates over a sparse permutation of 0..k-1.
  const swapped = new Map<number, number>();
  const at = (i: number): number => swapped.get(i) ?? i;
  const picked: number[] = [];
  for (let i = 0; i < d; i++) {
    const j = i + (rng.next() % (k - i));
    const vj = at(j);
    swapped.set(j, at(i));
    swapped.set(i, vj);
    picked.push(vj);
  }
  return picked.sort((a, b) => a - b);
}

export function xorInto(dst: Uint8Array, src: Uint8Array): void {
  for (let i = 0; i < dst.length; i++) dst[i] = dst[i]! ^ src[i]!;
}

/** Block data for `seq`: the source block itself or the XOR of the chosen source blocks. */
export function blockFor(blocks: Uint8Array[], transferId: Uint8Array, seq: number): Uint8Array {
  const k = blocks.length;
  if (seq < k) return blocks[seq]!.slice();
  const out = new Uint8Array(blocks[0]!.length);
  for (const i of blockIndices(transferId, k, seq)) xorInto(out, blocks[i]!);
  return out;
}

/** Splits a payload into k zero-padded blocks of blockSize bytes (k >= 1). */
export function splitBlocks(payload: Uint8Array, blockSize: number): Uint8Array[] {
  const k = Math.max(1, Math.ceil(payload.length / blockSize));
  const blocks: Uint8Array[] = [];
  for (let i = 0; i < k; i++) {
    const b = new Uint8Array(blockSize);
    b.set(payload.subarray(i * blockSize, (i + 1) * blockSize));
    blocks.push(b);
  }
  return blocks;
}
