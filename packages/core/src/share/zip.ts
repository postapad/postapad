// Minimal ZIP writer and reader for exports and share bundles: STORE only (no compression), UTF-8 names, CRC-32.
// Pure TypeScript, no DOM. Not a general ZIP library: no ZIP64, no encryption, no compression.
// The reader is strict and bounded (docs/SHARE.md, "ZIP container"): it refuses anything it cannot read safely
// instead of guessing, and never allocates more than the archive's own size.
import { utf8Decode, utf8Encode } from "./bytes";

export interface ZipEntry {
  /** Path inside the archive with `/` separators; no leading slash. */
  readonly name: string;
  readonly data: Uint8Array;
}

/** MS-DOS date and time words of an entry. */
export interface DosDateTime {
  readonly date: number;
  readonly time: number;
}

/** Why an archive cannot be read: not a ZIP, a ZIP feature this reader refuses, or a damaged/unsafe archive. */
export type ZipErrorCode = "not-a-zip" | "unsupported-zip" | "corrupt-zip";

export class ZipError extends Error {
  override readonly name = "ZipError";
  constructor(
    readonly code: ZipErrorCode,
    message: string,
  ) {
    super(message);
  }
}

const SIG_LOCAL = 0x04034b50;
const SIG_CENTRAL = 0x02014b50;
const SIG_END = 0x06054b50;
const FLAG_ENCRYPTED = 0x0001;
const FLAG_UTF8 = 0x0800;
const MAX_ENTRIES = 0xffff;
const MAX_SIZE = 0xffffffff;

const TABLE = ((): Uint32Array => {
  const t = new Uint32Array(256);
  for (let n = 0; n < 256; n++) {
    let c = n;
    for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    t[n] = c >>> 0;
  }
  return t;
})();

/** CRC-32 (IEEE) of `data`. */
export function crc32(data: Uint8Array): number {
  let c = 0xffffffff;
  for (const byte of data) c = TABLE[(c ^ byte) & 0xff]! ^ (c >>> 8);
  return (c ^ 0xffffffff) >>> 0;
}

/** MS-DOS date and time words (local time, 2-second resolution, year clamped to 1980-2107). */
export function dosDateTime(d: Date): DosDateTime {
  const year = Math.min(2107, Math.max(1980, d.getFullYear()));
  return {
    date: ((year - 1980) << 9) | ((d.getMonth() + 1) << 5) | d.getDate(),
    time: (d.getHours() << 11) | (d.getMinutes() << 5) | (d.getSeconds() >> 1),
  };
}

/**
 * Builds a ZIP archive holding the entries in order, stored uncompressed. `modified` is a `Date` (written in the
 * device's local time, as ZIP tools expect) or exact DOS date/time words (for reproducible bytes).
 */
export function writeZip(
  entries: readonly ZipEntry[],
  modified: Date | DosDateTime = new Date(),
): Uint8Array {
  if (entries.length > MAX_ENTRIES) throw new RangeError("too many files for a ZIP archive");
  const { date, time } = modified instanceof Date ? dosDateTime(modified) : modified;
  const names = entries.map((e) => utf8Encode(e.name));
  let total = 22;
  entries.forEach((e, i) => {
    total += 30 + names[i]!.length + e.data.length + 46 + names[i]!.length;
  });
  if (total > MAX_SIZE) throw new RangeError("archive too large for a ZIP archive");
  const out = new Uint8Array(total);
  const v = new DataView(out.buffer);
  let p = 0;
  const offsets: number[] = [];
  const crcs: number[] = [];
  entries.forEach((e, i) => {
    const name = names[i]!;
    const crc = crc32(e.data);
    crcs.push(crc);
    offsets.push(p);
    v.setUint32(p, SIG_LOCAL, true);
    v.setUint16(p + 4, 20, true); // version needed
    v.setUint16(p + 6, FLAG_UTF8, true);
    v.setUint16(p + 8, 0, true); // method: store
    v.setUint16(p + 10, time, true);
    v.setUint16(p + 12, date, true);
    v.setUint32(p + 14, crc, true);
    v.setUint32(p + 18, e.data.length, true);
    v.setUint32(p + 22, e.data.length, true);
    v.setUint16(p + 26, name.length, true);
    v.setUint16(p + 28, 0, true); // extra length
    out.set(name, p + 30);
    out.set(e.data, p + 30 + name.length);
    p += 30 + name.length + e.data.length;
  });
  const centralStart = p;
  entries.forEach((e, i) => {
    const name = names[i]!;
    v.setUint32(p, SIG_CENTRAL, true);
    v.setUint16(p + 4, 20, true); // version made by
    v.setUint16(p + 6, 20, true); // version needed
    v.setUint16(p + 8, FLAG_UTF8, true);
    v.setUint16(p + 10, 0, true);
    v.setUint16(p + 12, time, true);
    v.setUint16(p + 14, date, true);
    v.setUint32(p + 16, crcs[i]!, true);
    v.setUint32(p + 20, e.data.length, true);
    v.setUint32(p + 24, e.data.length, true);
    v.setUint16(p + 28, name.length, true);
    // extra, comment, disk, internal attrs, external attrs stay 0
    v.setUint32(p + 42, offsets[i]!, true);
    out.set(name, p + 46);
    p += 46 + name.length;
  });
  v.setUint32(p, SIG_END, true);
  v.setUint16(p + 8, entries.length, true);
  v.setUint16(p + 10, entries.length, true);
  v.setUint32(p + 12, p - centralStart, true);
  v.setUint32(p + 16, centralStart, true);
  return out;
}

const sameBytes = (a: Uint8Array, b: Uint8Array): boolean =>
  a.length === b.length && a.every((x, i) => x === b[i]);

/**
 * Reads a STORE-only archive (as `writeZip` makes) and verifies every CRC. Throws `ZipError`: `not-a-zip` without an
 * end-of-central-directory record; `unsupported-zip` for compression, encryption, ZIP64 or several disks;
 * `corrupt-zip` for bad signatures, out-of-range or overlapping data, a local name that differs from the central
 * one, a name that is not UTF-8, a duplicate name or a CRC mismatch.
 */
export function readZip(bytes: Uint8Array): ZipEntry[] {
  const v = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const len = bytes.length;
  let end = -1;
  for (let i = len - 22; i >= 0 && i >= len - 22 - 0xffff; i--) {
    if (v.getUint32(i, true) === SIG_END) {
      end = i;
      break;
    }
  }
  if (end < 0) throw new ZipError("not-a-zip", "not a ZIP archive");
  const corrupt = (what: string): never => {
    throw new ZipError("corrupt-zip", what);
  };
  if (v.getUint16(end + 4, true) !== 0 || v.getUint16(end + 6, true) !== 0)
    throw new ZipError("unsupported-zip", "multi-disk archives are not supported");
  const count = v.getUint16(end + 10, true);
  const cdSize = v.getUint32(end + 12, true);
  const cdStart = v.getUint32(end + 16, true);
  if (cdSize === MAX_SIZE || cdStart === MAX_SIZE)
    throw new ZipError("unsupported-zip", "ZIP64 archives are not supported");
  if (v.getUint16(end + 8, true) !== count) corrupt("entry counts disagree");
  if (cdStart + cdSize > end) corrupt("central directory out of range");
  const names = new Set<string>();
  const found: { name: string; local: number; start: number; size: number; crc: number }[] = [];
  let p = cdStart;
  for (let n = 0; n < count; n++) {
    if (p + 46 > cdStart + cdSize || v.getUint32(p, true) !== SIG_CENTRAL)
      corrupt("bad central directory");
    const flags = v.getUint16(p + 8, true);
    const method = v.getUint16(p + 10, true);
    const crc = v.getUint32(p + 16, true);
    const packed = v.getUint32(p + 20, true);
    const size = v.getUint32(p + 24, true);
    const nameLen = v.getUint16(p + 28, true);
    const extraLen = v.getUint16(p + 30, true);
    const commentLen = v.getUint16(p + 32, true);
    const local = v.getUint32(p + 42, true);
    const next = p + 46 + nameLen + extraLen + commentLen;
    if (next > cdStart + cdSize) corrupt("bad central directory");
    if (flags & FLAG_ENCRYPTED)
      throw new ZipError("unsupported-zip", "encrypted entries are not supported");
    if (method !== 0) throw new ZipError("unsupported-zip", "compressed entries are not supported");
    if (packed === MAX_SIZE || size === MAX_SIZE || local === MAX_SIZE)
      throw new ZipError("unsupported-zip", "ZIP64 entries are not supported");
    if (packed !== size) corrupt("stored entry sizes disagree");
    const rawName = bytes.subarray(p + 46, p + 46 + nameLen);
    const name = utf8Decode(rawName) ?? corrupt("entry name is not UTF-8");
    if (names.has(name)) corrupt(`duplicate entry ${name}`);
    names.add(name);
    if (local + 30 > cdStart || v.getUint32(local, true) !== SIG_LOCAL) corrupt("bad local header");
    const localNameLen = v.getUint16(local + 26, true);
    const start = local + 30 + localNameLen + v.getUint16(local + 28, true);
    if (start + size > cdStart) corrupt(`data of ${name} out of range`);
    if (!sameBytes(bytes.subarray(local + 30, local + 30 + localNameLen), rawName))
      corrupt(`local name of ${name} differs`);
    found.push({ name, local, start, size, crc });
    p = next;
  }
  // Checked before any data is copied: overlapping entries could otherwise make a small archive expand.
  const byOffset = [...found].sort((a, b) => a.local - b.local);
  for (let i = 1; i < byOffset.length; i++) {
    if (byOffset[i]!.local < byOffset[i - 1]!.start + byOffset[i - 1]!.size)
      corrupt("entries overlap");
  }
  return found.map((f) => {
    const data = bytes.slice(f.start, f.start + f.size);
    if (crc32(data) !== f.crc) corrupt(`CRC mismatch in ${f.name}`);
    return { name: f.name, data };
  });
}
