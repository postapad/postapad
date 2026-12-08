// Reads ZIP archives made by other apps (Obsidian, Notion, Google Takeout): STORE and DEFLATE entries.
// Inflating uses the browser's DecompressionStream, so nothing is executed and nothing leaves the device.
// Not a general ZIP library: no ZIP64, no encryption. Limits keep a hostile archive from filling memory.
import { crc32, type ZipEntry } from "@postapad/core";

const SIG_LOCAL = 0x04034b50;
const SIG_CENTRAL = 0x02014b50;
const SIG_END = 0x06054b50;

/** Total uncompressed size of one archive (the browser holds the archive, its entries and the converted notes at once). */
export const MAX_ARCHIVE_BYTES = 512 * 1024 * 1024;
/** Entries of one archive. */
export const MAX_ARCHIVE_ENTRIES = 100_000;

export class ZipReadError extends Error {
  constructor(readonly reason: "not-zip" | "unsupported" | "corrupt" | "too-large" | "bad-name") {
    super(`zip: ${reason}`);
    this.name = "ZipReadError";
  }
}

/** Inflates `data` into one buffer of the declared `size` (no chunk list kept next to the output). */
async function inflateRaw(data: Uint8Array, size: number): Promise<Uint8Array> {
  // Not Blob.stream(): WebKit reads a Blob through an internal blob: load that reports an uncaught error when the page
  // is torn down mid-read (a reload while bundled plugins are being installed).
  const source = new ReadableStream<BufferSource>({
    start(controller) {
      controller.enqueue(data as Uint8Array<ArrayBuffer>);
      controller.close();
    },
  });
  const stream = source.pipeThrough(new DecompressionStream("deflate-raw"));
  const reader = stream.getReader();
  const out = new Uint8Array(size);
  let total = 0;
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      if (total + value.length > size) {
        await reader.cancel();
        throw new ZipReadError("too-large");
      }
      out.set(value, total);
      total += value.length;
    }
  } catch (e) {
    if (e instanceof ZipReadError) throw e;
    throw new ZipReadError("corrupt");
  }
  // Shorter than declared: the caller's size check reports it as corrupt.
  return total === size ? out : out.slice(0, total);
}

export interface ZipReadOptions {
  /** Most entries accepted (default `MAX_ARCHIVE_ENTRIES`); more is `too-large`. */
  readonly maxEntries?: number;
  /**
   * Names exactly as stored: they must be valid UTF-8 (else `bad-name`) and a backslash stays a backslash, so the
   * caller's own path check sees it. The default reads names leniently and turns backslashes into `/`.
   */
  readonly literalNames?: boolean;
}

/**
 * Entries of an archive (folders left out), each CRC-checked. Throws `ZipReadError`.
 * `budget` is the uncompressed size still allowed, shared with nested archives.
 */
export async function readZipArchive(
  bytes: Uint8Array,
  budget: { left: number } = { left: MAX_ARCHIVE_BYTES },
  options: ZipReadOptions = {},
): Promise<ZipEntry[]> {
  const v = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  let end = -1;
  for (let i = bytes.length - 22; i >= 0 && i >= bytes.length - 22 - 0xffff; i--) {
    if (v.getUint32(i, true) === SIG_END) {
      end = i;
      break;
    }
  }
  if (end < 0) throw new ZipReadError("not-zip");
  const count = v.getUint16(end + 10, true);
  if (count > (options.maxEntries ?? MAX_ARCHIVE_ENTRIES)) throw new ZipReadError("too-large");
  let p = v.getUint32(end + 16, true);
  const dec = new TextDecoder("utf-8", { fatal: options.literalNames === true });
  const out: ZipEntry[] = [];
  for (let n = 0; n < count; n++) {
    if (p + 46 > bytes.length || v.getUint32(p, true) !== SIG_CENTRAL)
      throw new ZipReadError("corrupt");
    const flags = v.getUint16(p + 8, true);
    const method = v.getUint16(p + 10, true);
    const crc = v.getUint32(p + 16, true);
    const packed = v.getUint32(p + 20, true);
    const size = v.getUint32(p + 24, true);
    const nameLen = v.getUint16(p + 28, true);
    const extraLen = v.getUint16(p + 30, true);
    const commentLen = v.getUint16(p + 32, true);
    const local = v.getUint32(p + 42, true);
    let name: string;
    try {
      name = dec.decode(bytes.subarray(p + 46, p + 46 + nameLen));
    } catch {
      throw new ZipReadError("bad-name");
    }
    if (options.literalNames !== true) name = name.replaceAll(String.fromCharCode(92), "/");
    p += 46 + nameLen + extraLen + commentLen;
    if (name.endsWith("/")) continue;
    if (flags & 1 || (method !== 0 && method !== 8) || packed === 0xffffffff || size === 0xffffffff)
      throw new ZipReadError("unsupported");
    if (size > budget.left) throw new ZipReadError("too-large");
    if (local + 30 > bytes.length || v.getUint32(local, true) !== SIG_LOCAL)
      throw new ZipReadError("corrupt");
    const start = local + 30 + v.getUint16(local + 26, true) + v.getUint16(local + 28, true);
    if (start + packed > bytes.length) throw new ZipReadError("corrupt");
    const raw = bytes.subarray(start, start + packed);
    const data = method === 0 ? raw.slice() : await inflateRaw(raw, size);
    if (data.length !== size || crc32(data) !== crc) throw new ZipReadError("corrupt");
    budget.left -= data.length;
    out.push({ name, data });
  }
  return out;
}
