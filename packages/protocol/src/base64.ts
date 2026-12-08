// Strict base64 (RFC 4648): standard alphabet with padding for signal bodies, base64url without
// padding for resume tokens and pair rooms. Decoding rejects every non-canonical form, so equal bytes
// always have equal text (the Rust crate applies the same rule).

const STD = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/";
const URL = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789-_";

function lookup(alphabet: string): Int16Array {
  const t = new Int16Array(128).fill(-1);
  for (let i = 0; i < alphabet.length; i++) t[alphabet.charCodeAt(i)] = i;
  return t;
}
const STD_LOOKUP = lookup(STD);
const URL_LOOKUP = lookup(URL);

function encode(bytes: Uint8Array, alphabet: string, pad: boolean): string {
  let out = "";
  for (let i = 0; i < bytes.length; i += 3) {
    const rest = Math.min(3, bytes.length - i);
    const n = (bytes[i]! << 16) | ((bytes[i + 1] ?? 0) << 8) | (bytes[i + 2] ?? 0);
    for (let k = 0; k < 4; k++) {
      if (k <= rest) out += alphabet[(n >> (18 - 6 * k)) & 63]!;
      else if (pad) out += "=";
    }
  }
  return out;
}

function decode(text: string, table: Int16Array, pad: boolean): Uint8Array | null {
  let data = text;
  if (pad) {
    if (text.length % 4 !== 0) return null;
    const n = text.endsWith("==") ? 2 : text.endsWith("=") ? 1 : 0;
    data = text.slice(0, text.length - n);
  } else if (text.length % 4 === 1) {
    return null;
  }
  const out = new Uint8Array(Math.floor((data.length * 3) / 4));
  let acc = 0;
  let bits = 0;
  let o = 0;
  for (let i = 0; i < data.length; i++) {
    const c = data.charCodeAt(i);
    const v = c < 128 ? table[c]! : -1;
    if (v < 0) return null;
    acc = ((acc << 6) | v) & 0xffffff;
    bits += 6;
    if (bits >= 8) {
      bits -= 8;
      out[o++] = (acc >> bits) & 0xff;
    }
  }
  // Leftover bits must be zero (canonical form).
  if ((acc & ((1 << bits) - 1)) !== 0) return null;
  return out;
}

/** Standard base64 with padding. */
export function encodeBase64(bytes: Uint8Array): string {
  return encode(bytes, STD, true);
}

/** Strict standard base64 with padding; `null` for anything non-canonical. */
export function decodeBase64(text: string): Uint8Array | null {
  return decode(text, STD_LOOKUP, true);
}

/** base64url without padding. */
export function encodeBase64Url(bytes: Uint8Array): string {
  return encode(bytes, URL, false);
}

/** Strict base64url without padding; `null` for anything non-canonical. */
export function decodeBase64Url(text: string): Uint8Array | null {
  return decode(text, URL_LOOKUP, false);
}
