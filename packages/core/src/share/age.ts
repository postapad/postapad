// Encrypted share bundle (docs/SHARE.md, "Encrypted bundles"): age v1 (https://age-encryption.org/v1)
// over the plain bundle bytes, either with one passphrase (scrypt) or for age recipients (X25519 or
// hybrid post-quantum), never both.
// The Rust twin is crates/postapad-core/src/share/age.rs; both pass fixtures/share/age/.
//
// Not exported from the package index: `age-encryption` is loaded only where encryption is used
// (import "@postapad/core/share/age"). scrypt runs synchronously inside these async functions, so apps
// call them from a Web Worker to keep the page responsive. Pure TypeScript: no DOM, Node or Electron APIs.
import { Decrypter, Encrypter, armor } from "age-encryption";

/** scrypt work factor (log2 N) the writer uses: 64 MiB of memory, about a second on a phone. */
export const AGE_SCRYPT_WRITE_LOG_N = 16;
/** Readers refuse a passphrase file whose scrypt work factor is above this (1 GiB; a guard against denial of service). */
export const AGE_SCRYPT_MAX_LOG_N = 20;
/** A passphrase the writer accepts has at least this many characters (Unicode code points). */
export const SHARE_PASSPHRASE_MIN_CHARS = 12;

const AGE_V1_LINE = "age-encryption.org/v1\n";
const ARMOR_BEGIN = "-----BEGIN AGE ENCRYPTED FILE-----";
const BECH32_CHARS = "qpzry9x8gf2tvdw0s3jn54khce6mua7l";
const BECH32_UPPER = BECH32_CHARS.toUpperCase();
/** Key string shapes (the age library then checks the checksum and the key itself). */
const X25519_RECIPIENT = new RegExp(`^age1[${BECH32_CHARS}]{58}$`);
const PQ_RECIPIENT = new RegExp(`^age1pq1[${BECH32_CHARS}]+$`);
const X25519_IDENTITY = new RegExp(`^AGE-SECRET-KEY-1[${BECH32_UPPER}]{58}$`);
const PQ_IDENTITY = new RegExp(`^AGE-SECRET-KEY-PQ-1[${BECH32_UPPER}]{58}$`);
const PASSPHRASE_ALPHABET = "0123456789abcdefghjkmnpqrstvwxyz";
/** A header line longer than this refuses the file (the longest real one, a post-quantum stanza, is ~1.5 KB). */
const AGE_HEADER_LINE_MAX = 64 * 1024;

/**
 * Why an encrypted bundle could not be read or written (docs/SHARE.md). The same codes as the Rust twin.
 * - `not-age`: the file is not an age v1 file (binary or armored).
 * - `corrupt`: a damaged or invalid header, armor or payload, or a passphrase stanza next to others.
 * - `work-factor-too-high`: the passphrase file asks for scrypt above {@link AGE_SCRYPT_MAX_LOG_N}.
 * - `no-key`: no passphrase and no identity were given (read), or no recipient (write).
 * - `wrong-key`: none of the given passphrase or identities opens the file.
 * - `invalid-key`: a recipient or identity string is not an X25519 or hybrid post-quantum age key, or the
 *   recipients mix the two kinds (age forbids it: it would undo the post-quantum protection).
 * - `weak-passphrase`: the writer's passphrase is shorter than {@link SHARE_PASSPHRASE_MIN_CHARS}.
 * - `invalid-work-factor`: the writer's work factor is not an integer from 1 to {@link AGE_SCRYPT_MAX_LOG_N}.
 */
export type ShareAgeErrorCode =
  | "not-age"
  | "corrupt"
  | "work-factor-too-high"
  | "no-key"
  | "wrong-key"
  | "invalid-key"
  | "weak-passphrase"
  | "invalid-work-factor";

export class ShareAgeError extends Error {
  override readonly name = "ShareAgeError";
  constructor(
    readonly code: ShareAgeErrorCode,
    message: string,
  ) {
    super(message);
  }
}

/** What the header of an encrypted bundle says, read without any key. */
export type ShareAgeHeader =
  | { readonly kind: "passphrase"; readonly logN: number }
  /** `stanzaTypes`: the first argument of every recipient stanza, in header order (e.g. `X25519`). */
  | { readonly kind: "recipients"; readonly stanzaTypes: readonly string[] };

/**
 * How to lock a bundle: one passphrase, or one or more recipients, all X25519 (`age1…`) or all hybrid
 * post-quantum (`age1pq1…`).
 */
export type ShareAgeLock =
  | {
      readonly passphrase: string;
      /** Default {@link AGE_SCRYPT_WRITE_LOG_N}. */ readonly workFactor?: number;
    }
  | { readonly recipients: readonly string[] };

/** Keys to try when opening: a passphrase and/or identities (`AGE-SECRET-KEY-1…`, `AGE-SECRET-KEY-PQ-1…`). */
export interface ShareAgeKeys {
  readonly passphrase?: string;
  readonly identities?: readonly string[];
}

/** True when the bytes start like an age v1 file, binary or armored (a cheap sniff, no parsing). */
export function isAgeFile(data: Uint8Array): boolean {
  return startsWithAscii(data, AGE_V1_LINE) || startsWithAscii(data, ARMOR_BEGIN);
}

/**
 * Reads the header of an encrypted bundle without a key: passphrase (with its work factor) or recipients.
 * Throws {@link ShareAgeError} `not-age`, `corrupt` or `work-factor-too-high`.
 */
export function inspectShareAge(data: Uint8Array): ShareAgeHeader {
  return inspectBinary(dearmor(data));
}

/** Encrypts plain bundle bytes. The output is binary age v1 (`.zip.age`); age encryption is randomised. */
export async function encryptShareBundle(
  plain: Uint8Array,
  lock: ShareAgeLock,
): Promise<Uint8Array> {
  const e = new Encrypter();
  if ("passphrase" in lock) {
    const workFactor = lock.workFactor ?? AGE_SCRYPT_WRITE_LOG_N;
    if (!Number.isInteger(workFactor) || workFactor < 1 || workFactor > AGE_SCRYPT_MAX_LOG_N)
      throw new ShareAgeError(
        "invalid-work-factor",
        `work factor must be 1 to ${AGE_SCRYPT_MAX_LOG_N}`,
      );
    if (codePoints(lock.passphrase) < SHARE_PASSPHRASE_MIN_CHARS)
      throw new ShareAgeError(
        "weak-passphrase",
        `a passphrase needs at least ${SHARE_PASSPHRASE_MIN_CHARS} characters`,
      );
    e.setPassphrase(lock.passphrase);
    e.setScryptWorkFactor(workFactor);
  } else {
    if (lock.recipients.length === 0) throw new ShareAgeError("no-key", "no recipient");
    const pq = lock.recipients.filter((r) => PQ_RECIPIENT.test(r)).length;
    for (const r of lock.recipients) {
      if (!X25519_RECIPIENT.test(r) && !PQ_RECIPIENT.test(r))
        throw new ShareAgeError("invalid-key", "not an age recipient");
      try {
        e.addRecipient(r);
      } catch {
        throw new ShareAgeError("invalid-key", "not an age recipient");
      }
    }
    if (pq !== 0 && pq !== lock.recipients.length)
      throw new ShareAgeError(
        "invalid-key",
        "X25519 and post-quantum recipients cannot be mixed in one file",
      );
  }
  try {
    return await e.encrypt(plain);
  } catch (err) {
    // A recipient whose checksum is fine but whose point is unusable fails only here.
    throw new ShareAgeError("invalid-key", err instanceof Error ? err.message : String(err));
  }
}

/**
 * Decrypts an encrypted bundle (binary or armored) to the plain bundle bytes. The header is checked
 * first (so a too-high work factor is refused before any scrypt work), then the keys are tried.
 * Throws {@link ShareAgeError}.
 */
export async function decryptShareBundle(
  data: Uint8Array,
  keys: ShareAgeKeys,
): Promise<Uint8Array> {
  const binary = dearmor(data);
  inspectBinary(binary);
  const identities = keys.identities ?? [];
  if (keys.passphrase === undefined && identities.length === 0)
    throw new ShareAgeError("no-key", "no passphrase or identity given");
  const d = new Decrypter();
  if (keys.passphrase !== undefined) d.addPassphrase(keys.passphrase);
  for (const id of identities) {
    if (!X25519_IDENTITY.test(id) && !PQ_IDENTITY.test(id))
      throw new ShareAgeError("invalid-key", "not an age identity");
    try {
      d.addIdentity(id);
    } catch {
      throw new ShareAgeError("invalid-key", "not an age identity");
    }
  }
  try {
    return await d.decrypt(binary);
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    if (message === "invalid identity")
      throw new ShareAgeError("invalid-key", "not an age identity");
    if (message.startsWith("no identity matched")) throw new ShareAgeError("wrong-key", message);
    if (message.includes("work factor")) throw new ShareAgeError("work-factor-too-high", message);
    throw new ShareAgeError("corrupt", message);
  }
}

/**
 * A new random passphrase for a bundle: 20 characters from a 32-letter alphabet (100 bits), lower case,
 * without the easily confused i, l, o and u, in four groups of five joined by `-` (the dashes are part
 * of the passphrase). `random` defaults to `globalThis.crypto.getRandomValues`.
 */
export function generateSharePassphrase(random?: (bytes: Uint8Array) => Uint8Array): string {
  const fill = random ?? defaultRandom();
  const bytes = fill(new Uint8Array(20));
  let out = "";
  for (let i = 0; i < 20; i++) {
    if (i > 0 && i % 5 === 0) out += "-";
    // 256 is a multiple of 32, so the low five bits are uniform.
    out += PASSPHRASE_ALPHABET.charAt((bytes[i] ?? 0) & 31);
  }
  return out;
}

function defaultRandom(): (bytes: Uint8Array) => Uint8Array {
  const c = (globalThis as { crypto?: { getRandomValues?: (a: Uint8Array) => Uint8Array } }).crypto;
  if (!c || typeof c.getRandomValues !== "function")
    throw new Error("No crypto.getRandomValues available; pass a random source");
  return (a) => c.getRandomValues!(a);
}

/** Unicode code points (a surrogate pair counts once, like a Rust `char`). */
function codePoints(s: string): number {
  let n = 0;
  for (let i = 0; i < s.length; i++) {
    const c = s.charCodeAt(i);
    if (c >= 0xd800 && c <= 0xdbff && i + 1 < s.length) {
      const d = s.charCodeAt(i + 1);
      if (d >= 0xdc00 && d <= 0xdfff) i++;
    }
    n++;
  }
  return n;
}

// ---- header ----

function startsWithAscii(data: Uint8Array, prefix: string): boolean {
  if (data.length < prefix.length) return false;
  for (let i = 0; i < prefix.length; i++) if (data[i] !== prefix.charCodeAt(i)) return false;
  return true;
}

/** Armored input (starts with the BEGIN line, docs/SHARE.md) → binary age; other input is returned as is. */
function dearmor(data: Uint8Array): Uint8Array {
  if (!startsWithAscii(data, ARMOR_BEGIN)) return data;
  for (const b of data)
    if (b > 0x7e) throw new ShareAgeError("corrupt", "armored file has non-ASCII bytes");
  let text = "";
  for (let i = 0; i < data.length; i += 0x8000)
    text += String.fromCharCode(...data.subarray(i, i + 0x8000));
  try {
    return armor.decode(text);
  } catch (err) {
    throw new ShareAgeError(
      "corrupt",
      `bad armor: ${err instanceof Error ? err.message : String(err)}`,
    );
  }
}

/**
 * Checks the binary header lines up to `--- ` (docs/SHARE.md): the version line, at least one stanza,
 * a passphrase (scrypt) stanza only on its own with a canonical work factor not above the cap.
 * The full syntax and the MAC are checked by the age library while decrypting.
 */
function inspectBinary(data: Uint8Array): ShareAgeHeader {
  if (!startsWithAscii(data, AGE_V1_LINE)) throw new ShareAgeError("not-age", "not an age v1 file");
  const stanzas: string[][] = [];
  let pos = AGE_V1_LINE.length;
  for (;;) {
    const end = data.indexOf(0x0a, pos);
    if (end < 0 || end - pos > AGE_HEADER_LINE_MAX)
      throw new ShareAgeError("corrupt", "age header has no end");
    const line = latin1(data.subarray(pos, end));
    pos = end + 1;
    if (line.startsWith("--- ")) break;
    if (line.startsWith("-> ")) stanzas.push(line.slice(3).split(" "));
  }
  if (stanzas.length === 0) throw new ShareAgeError("corrupt", "age header has no recipient");
  const scrypt = stanzas.find((s) => s[0] === "scrypt");
  if (scrypt === undefined)
    return { kind: "recipients", stanzaTypes: stanzas.map((s) => s[0] ?? "") };
  if (stanzas.length !== 1)
    throw new ShareAgeError("corrupt", "a passphrase stanza must be the only one in the header");
  const logN = scrypt[2];
  if (scrypt.length !== 3 || logN === undefined || !/^[1-9][0-9]*$/.test(logN))
    throw new ShareAgeError("corrupt", "invalid passphrase stanza");
  if (logN.length > 2 || Number(logN) > AGE_SCRYPT_MAX_LOG_N)
    throw new ShareAgeError(
      "work-factor-too-high",
      `passphrase work factor ${logN} is above ${AGE_SCRYPT_MAX_LOG_N}`,
    );
  return { kind: "passphrase", logN: Number(logN) };
}

function latin1(bytes: Uint8Array): string {
  let s = "";
  for (const b of bytes) s += String.fromCharCode(b);
  return s;
}

// ---- age key strings from raw X25519 keys ------------------------------------------------------------------------
// A device keeps its file-encryption key pair as raw 32-byte X25519 keys. age writes the same keys as Bech32 strings
// (`age1…` recipient, `AGE-SECRET-KEY-1…` identity), so these two functions are all a device needs to lock a bundle
// for a paired device and to open one locked for itself.

const BECH32_GENERATORS = [0x3b6a57b2, 0x26508e6d, 0x1ea119fa, 0x3d4233dd, 0x2a1462b3];

function bech32Polymod(values: readonly number[]): number {
  let chk = 1;
  for (const v of values) {
    const top = chk >>> 25;
    chk = ((chk & 0x1ffffff) << 5) ^ v;
    for (let i = 0; i < 5; i++) if ((top >>> i) & 1) chk ^= BECH32_GENERATORS[i]!;
  }
  return chk >>> 0;
}

/** Bech32 (BIP 173) of 8-bit data under `hrp`, lower case. */
export function bech32Encode(hrp: string, data: Uint8Array): string {
  const words: number[] = [];
  let acc = 0;
  let bits = 0;
  for (const byte of data) {
    acc = (acc << 8) | byte;
    bits += 8;
    while (bits >= 5) {
      bits -= 5;
      words.push((acc >>> bits) & 31);
    }
    acc &= (1 << bits) - 1;
  }
  if (bits > 0) words.push((acc << (5 - bits)) & 31);
  const expanded = [
    ...Array.from(hrp, (c) => c.charCodeAt(0) >>> 5),
    0,
    ...Array.from(hrp, (c) => c.charCodeAt(0) & 31),
  ];
  const mod = bech32Polymod([...expanded, ...words, 0, 0, 0, 0, 0, 0]) ^ 1;
  const checksum = Array.from({ length: 6 }, (_, i) => (mod >>> (5 * (5 - i))) & 31);
  return `${hrp}1${[...words, ...checksum].map((w) => BECH32_CHARS.charAt(w)).join("")}`;
}

/** Bech32 string (either case) to its hrp and 8-bit data, or null when it is not valid Bech32. */
export function bech32Decode(text: string): { hrp: string; data: Uint8Array } | null {
  if (text !== text.toLowerCase() && text !== text.toUpperCase()) return null;
  const s = text.toLowerCase();
  const at = s.lastIndexOf("1");
  if (at < 1 || s.length - at - 1 < 6) return null;
  const hrp = s.slice(0, at);
  const words: number[] = [];
  for (const c of s.slice(at + 1)) {
    const w = BECH32_CHARS.indexOf(c);
    if (w < 0) return null;
    words.push(w);
  }
  const expanded = [
    ...Array.from(hrp, (c) => c.charCodeAt(0) >>> 5),
    0,
    ...Array.from(hrp, (c) => c.charCodeAt(0) & 31),
  ];
  if (bech32Polymod([...expanded, ...words]) !== 1) return null;
  const out: number[] = [];
  let acc = 0;
  let bits = 0;
  for (const w of words.slice(0, -6)) {
    acc = (acc << 5) | w;
    bits += 5;
    if (bits >= 8) {
      bits -= 8;
      out.push((acc >>> bits) & 255);
    }
    acc &= (1 << bits) - 1;
  }
  return { hrp, data: Uint8Array.from(out) };
}

/** The age recipient string (`age1…`) of a raw 32-byte X25519 public key. */
export function ageRecipientFromPublic(publicKey: Uint8Array): string {
  if (publicKey.length !== 32) throw new ShareAgeError("invalid-key", "an X25519 key has 32 bytes");
  return bech32Encode("age", publicKey);
}

/** The age identity string (`AGE-SECRET-KEY-1…`) of a raw 32-byte X25519 private key. */
export function ageIdentityFromPrivate(privateKey: Uint8Array): string {
  if (privateKey.length !== 32)
    throw new ShareAgeError("invalid-key", "an X25519 key has 32 bytes");
  return bech32Encode("age-secret-key-", privateKey).toUpperCase();
}
