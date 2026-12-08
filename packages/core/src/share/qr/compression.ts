// Compression is injected: packages/core has no DOM, so callers pass deflate-raw functions. `platformCompression`
// builds them from CompressionStream / DecompressionStream when the host provides those (browsers, Node 18+).
import { QrError } from "./errors";
import { QR_DEFAULT_MAX_INFLATED_BYTES } from "./limits";

export interface QrCompression {
  deflateRaw(data: Uint8Array): Promise<Uint8Array>;
  /** Must reject (any error) once the output would exceed maxBytes. */
  inflateRaw(data: Uint8Array, maxBytes: number): Promise<Uint8Array>;
}

interface StreamLike {
  writable: {
    getWriter(): {
      write(c: Uint8Array): Promise<void>;
      close(): Promise<void>;
      abort(r?: unknown): Promise<void>;
    };
  };
  readable: {
    getReader(): {
      read(): Promise<{ done: boolean; value?: Uint8Array }>;
      cancel(r?: unknown): Promise<void>;
    };
  };
}
type StreamCtor = new (format: string) => StreamLike;

async function pipe(stream: StreamLike, data: Uint8Array, maxBytes: number): Promise<Uint8Array> {
  const writer = stream.writable.getWriter();
  const reader = stream.readable.getReader();
  // Write and read concurrently, otherwise back-pressure deadlocks on large inputs.
  const writing = writer.write(data).then(() => writer.close());
  writing.catch(() => undefined); // failures surface through the reader or the await below
  const chunks: Uint8Array[] = [];
  let total = 0;
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      total += value!.length;
      if (total > maxBytes) {
        await reader.cancel("too large");
        await writer.abort("too large").catch(() => undefined);
        throw new QrError("too-large", "decompressed data exceeds the limit");
      }
      chunks.push(value!);
    }
    await writing;
  } catch (e) {
    if (e instanceof QrError) throw e;
    throw new QrError("compression", "deflate-raw stream failed");
  }
  const out = new Uint8Array(total);
  let off = 0;
  for (const c of chunks) {
    out.set(c, off);
    off += c.length;
  }
  return out;
}

/** deflate-raw via the host's CompressionStream, or null when unavailable (then send uncompressed). */
export function platformCompression(host: object = globalThis): QrCompression | null {
  const h = host as { CompressionStream?: StreamCtor; DecompressionStream?: StreamCtor };
  const C = h.CompressionStream;
  const D = h.DecompressionStream;
  if (!C || !D) return null;
  return {
    deflateRaw: (data) => pipe(new C("deflate-raw"), data, Number.MAX_SAFE_INTEGER),
    inflateRaw: (data, maxBytes) => pipe(new D("deflate-raw"), data, maxBytes),
  };
}

export { QR_DEFAULT_MAX_INFLATED_BYTES };
