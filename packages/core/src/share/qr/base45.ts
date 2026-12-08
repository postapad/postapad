// Base45 (RFC 9285): bytes <-> text over the QR alphanumeric alphabet.
import { QrError } from "./errors";

const ALPHABET = "0123456789ABCDEFGHIJKLMNOPQRSTUVWXYZ $%*+-./:";
const LOOKUP = new Map<string, number>(ALPHABET.split("").map((c, i) => [c, i]));

export function base45Encode(bytes: Uint8Array): string {
  let out = "";
  let i = 0;
  for (; i + 1 < bytes.length; i += 2) {
    const n = bytes[i]! * 256 + bytes[i + 1]!;
    out += ALPHABET[n % 45]! + ALPHABET[Math.floor(n / 45) % 45]! + ALPHABET[Math.floor(n / 2025)]!;
  }
  if (i < bytes.length) {
    const n = bytes[i]!;
    out += ALPHABET[n % 45]! + ALPHABET[Math.floor(n / 45)]!;
  }
  return out;
}

export function base45Decode(text: string): Uint8Array {
  const vals: number[] = [];
  for (const ch of text) {
    const v = LOOKUP.get(ch);
    if (v === undefined) throw new QrError("base45", "character outside the Base45 alphabet");
    vals.push(v);
  }
  if (vals.length % 3 === 1) throw new QrError("base45", "invalid Base45 length");
  const out: number[] = [];
  for (let i = 0; i < vals.length; i += 3) {
    if (i + 2 < vals.length) {
      const n = vals[i]! + vals[i + 1]! * 45 + vals[i + 2]! * 2025;
      if (n > 0xffff) throw new QrError("base45", "Base45 group out of range");
      out.push(n >> 8, n & 0xff);
    } else {
      const n = vals[i]! + vals[i + 1]! * 45;
      if (n > 0xff) throw new QrError("base45", "Base45 group out of range");
      out.push(n);
    }
  }
  return Uint8Array.from(out);
}
