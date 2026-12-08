// Spellings a relay might leak a secret in, and a search for them in recorded traffic (shared by the specs that read the relay log).

const BASE45 = "0123456789ABCDEFGHIJKLMNOPQRSTUVWXYZ $%*+-./:";

/** Base45 (RFC 9285, the QR transfer encoding): two bytes become three characters, a last odd byte two. */
function base45(bytes: Buffer): string {
  let out = "";
  let i = 0;
  for (; i + 1 < bytes.length; i += 2) {
    const n = bytes[i]! * 256 + bytes[i + 1]!;
    out += BASE45[n % 45]! + BASE45[Math.floor(n / 45) % 45]! + BASE45[Math.floor(n / 2025)]!;
  }
  if (i < bytes.length) out += BASE45[bytes[i]! % 45]! + BASE45[Math.floor(bytes[i]! / 45)]!;
  return out;
}

/**
 * Every spelling of `bytes` the relay might see by accident: raw, hex, base64, base64url and Base45. Text
 * encodings of a substring depend on where it starts, so each one is taken at every alignment, keeping only the
 * characters that do not depend on the neighbouring bytes.
 */
export function byteSpellings(bytes: Buffer): { name: string; bytes: Buffer }[] {
  const out: { name: string; bytes: Buffer }[] = [
    { name: "raw", bytes },
    { name: "hex", bytes: Buffer.from(bytes.toString("hex")) },
    { name: "HEX", bytes: Buffer.from(bytes.toString("hex").toUpperCase()) },
  ];
  for (const shift of [0, 1, 2]) {
    const padded = Buffer.concat([Buffer.alloc(shift, 0x41), bytes]);
    const skip = [0, 2, 3][shift]!;
    for (const kind of ["base64", "base64url"] as const) {
      const text = padded.toString(kind).replace(/=+$/, "");
      const core = text.slice(skip, Math.max(skip, text.length - 2));
      if (core.length >= 8)
        out.push({ name: `${kind}+${shift}`, bytes: Buffer.from(core, "latin1") });
    }
  }
  for (const shift of [0, 1]) {
    // A pad byte pairs with the first byte (three characters to skip); an odd tail is written as two characters
    // that would be three with the next byte, so it is dropped.
    const padded = Buffer.concat([Buffer.alloc(shift, 0x41), bytes]);
    const text = base45(padded);
    const core = text.slice(shift * 3, padded.length % 2 === 1 ? text.length - 2 : text.length);
    if (core.length >= 8) out.push({ name: `base45+${shift}`, bytes: Buffer.from(core, "latin1") });
  }
  return out;
}

/** Every spelling of the text `s` the relay might see by accident: UTF-16 (both byte orders), plus every spelling of its UTF-8 bytes. */
export function spellings(s: string): { name: string; bytes: Buffer }[] {
  const utf8 = Buffer.from(s, "utf8");
  return [
    ...byteSpellings(utf8).map((sp) => (sp.name === "raw" ? { ...sp, name: "utf-8" } : sp)),
    { name: "utf-16le", bytes: Buffer.from(s, "utf16le") },
    { name: "utf-16be", bytes: Buffer.from(s, "utf16le").swap16() },
  ];
}

/** The names of the spellings of `needles` found in `haystack`. */
export function findAny(haystack: Buffer, needles: string[]): string[] {
  const hits: string[] = [];
  for (const n of needles)
    for (const sp of spellings(n)) if (haystack.includes(sp.bytes)) hits.push(`${n} as ${sp.name}`);
  return hits;
}

/** The names of the spellings of the byte strings `needles` (named by their index) found in `haystack`. */
export function findBytes(haystack: Buffer, needles: Buffer[]): string[] {
  const hits: string[] = [];
  needles.forEach((n, i) => {
    for (const sp of byteSpellings(n))
      if (haystack.includes(sp.bytes)) hits.push(`bytes #${String(i)} as ${sp.name}`);
  });
  return hits;
}
