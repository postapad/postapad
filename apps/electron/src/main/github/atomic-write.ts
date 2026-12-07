// Durable JSON file writes for main: write a temp file, fsync it, then rename it over the target, all asynchronously
// (a large file never stalls the windows). A crash or power loss leaves the old file or the new one, never a partial
// one. Callers serialize their writes to one file (one writer).
import { mkdir, open, readFile, rename, rm } from "node:fs/promises";
import { dirname } from "node:path";

/** Items serialized per slice: a slice is a fraction of a millisecond of work, even for the biggest notes lists. */
const SLICE = 500;
/** Text collected before one write call. */
const BATCH_CHARS = 256 * 1024;

const isPlain = (v: unknown): v is Record<string, unknown> =>
  typeof v === "object" && v !== null && Object.getPrototypeOf(v) === Object.prototype;

/**
 * The text of `value` as slices whose concatenation equals `JSON.stringify(value)`. A big array that is
 * a property of the top-level object (the 10k-note base index, the blob id cache pairs) is cut into slices of
 * `SLICE` items, so no single `JSON.stringify` blocks main for long. Anything else is one slice.
 */
export function* jsonSlices(value: unknown): Generator<string> {
  if (!isPlain(value)) {
    yield JSON.stringify(value) ?? "null";
    return;
  }
  yield "{";
  let first = true;
  for (const [k, v] of Object.entries(value)) {
    // JSON.stringify leaves out properties whose value is undefined, a function or a symbol; so do we.
    if (v === undefined || typeof v === "function" || typeof v === "symbol") continue;
    yield `${first ? "" : ","}${JSON.stringify(k)}:`;
    first = false;
    if (Array.isArray(v) && v.length > SLICE) {
      yield "[";
      for (let i = 0; i < v.length; i += SLICE) {
        // Array.from, not slice().map(): a sparse array has holes that JSON.stringify writes as null.
        const part = Array.from(v.slice(i, i + SLICE), (x) => JSON.stringify(x) ?? "null");
        yield (i > 0 ? "," : "") + part.join(",");
      }
      yield "]";
    } else {
      yield JSON.stringify(v);
    }
  }
  yield "}";
}

export async function writeJsonDurable(file: string, value: unknown): Promise<void> {
  await mkdir(dirname(file), { recursive: true });
  const tmp = `${file}.tmp`;
  const h = await open(tmp, "w");
  try {
    // Sliced, and awaited per batch: main never spends one long stretch serializing a big file, and the temp file
    // gets the same bytes as one JSON.stringify would give. The rename below is still what publishes the file.
    let batch = "";
    for (const piece of jsonSlices(value)) {
      batch += piece;
      if (batch.length >= BATCH_CHARS) {
        await h.write(batch, null, "utf8");
        batch = "";
      }
    }
    if (batch.length > 0) await h.write(batch, null, "utf8");
    await h.sync();
  } finally {
    await h.close();
  }
  await rename(tmp, file);
}

/** The parsed JSON of a file, `null` when it is missing or corrupt. */
export async function readJsonFile(file: string): Promise<unknown> {
  try {
    return JSON.parse(await readFile(file, "utf8")) as unknown;
  } catch {
    return null;
  }
}

export const removeFiles = (...files: string[]): Promise<void[]> =>
  Promise.all(files.map((f) => rm(f, { force: true })));
