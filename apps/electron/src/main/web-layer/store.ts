// Content-addressed store of downloaded web layers under userData/web-layer/ (fs). Blobs are named by their sha256,
// written through tmp + rename after their size and hash matched, and hashed again on every read. Single writer: only
// the updater's serial queue calls the mutating methods (I-27).
//
//   state.json                    selection pointer, written tmp + fsync + rename
//   blobs/<sha256>                immutable file bodies
//   layers/<id>/release.json      exact signed bytes
//   layers/<id>/release.json.sig
//   tmp/<sha256>.<8 hex>.part     in-flight; emptied at open()
import { createHash, randomBytes } from "node:crypto";
import * as nodeFs from "node:fs/promises";
import { join } from "node:path";
import { isReleaseId, isReleaseVersion, isSha256, parseManifest, uniqueBlobs } from "./manifest";

export type StoreFs = Pick<
  typeof nodeFs,
  "mkdir" | "readdir" | "readFile" | "rm" | "rename" | "stat" | "open"
>;

export const MAX_FAILED = 50;
const MAX_COMPLETE = 50;

export interface WebLayerStateFile {
  readonly schema: 1;
  /** Stored layer to serve; null = embedded. */
  readonly active: string | null;
  /** Last layer that booted before `active` (null = embedded). */
  readonly previous: string | null;
  /** = active until its first `booted`. */
  readonly probation: string | null;
  readonly complete: readonly string[];
  /** Never offered again; capped at 50 (oldest dropped). */
  readonly failed: readonly string[];
  /** Highest version ever activated or embedded; never decreases. */
  readonly floor: { readonly version: string };
}

export const EMPTY_STATE: WebLayerStateFile = {
  schema: 1,
  active: null,
  previous: null,
  probation: null,
  complete: [],
  failed: [],
  floor: { version: "0.0.0" },
};

/** A blob whose bytes no longer match its name (disk damage or tampering). */
export class CorruptBlobError extends Error {
  constructor(readonly sha256: string) {
    super(`corrupt blob ${sha256}`);
    this.name = "CorruptBlobError";
  }
}

/** Why a blob write failed: `mismatch` (size or hash differ: retry may help), `disk` (fs error), `aborted`. */
export class BlobWriteError extends Error {
  constructor(readonly code: "mismatch" | "disk" | "aborted") {
    super(`blob write failed: ${code}`);
    this.name = "BlobWriteError";
  }
}

const idOrNull = (v: unknown): string | null | undefined =>
  v === null ? null : isReleaseId(v) ? v : undefined;

function idList(v: unknown, cap: number): string[] | null {
  if (!Array.isArray(v)) return null;
  const out: string[] = [];
  for (const x of v as unknown[]) {
    if (!isReleaseId(x)) return null;
    if (!out.includes(x)) out.push(x);
  }
  return out.slice(-cap);
}

/** Validates `state.json`. Null when anything is off (the caller then serves embedded). */
export function parseStateFile(raw: unknown): WebLayerStateFile | null {
  if (typeof raw !== "object" || raw === null || Array.isArray(raw)) return null;
  const r = raw as Record<string, unknown>;
  if (r.schema !== 1) return null;
  const active = idOrNull(r.active);
  const previous = idOrNull(r.previous);
  const probation = idOrNull(r.probation);
  if (active === undefined || previous === undefined || probation === undefined) return null;
  if (probation !== null && probation !== active) return null;
  const complete = idList(r.complete, MAX_COMPLETE);
  const failed = idList(r.failed, MAX_FAILED);
  if (!complete || !failed) return null;
  const floor = r.floor as Record<string, unknown> | null | undefined;
  if (typeof floor !== "object" || floor === null || !isReleaseVersion(floor.version)) return null;
  return {
    schema: 1,
    active,
    previous,
    probation,
    complete,
    failed,
    floor: { version: floor.version },
  };
}

/** Appends `id` to `failed`, dropping the oldest beyond the cap. */
export function addFailed(failed: readonly string[], id: string): string[] {
  return [...failed.filter((f) => f !== id), id].slice(-MAX_FAILED);
}

const isNoEnt = (e: unknown): boolean =>
  typeof e === "object" && e !== null && (e as { code?: unknown }).code === "ENOENT";

export interface LayerBytes {
  readonly manifest: Buffer;
  readonly sig: Buffer;
}

export interface WebStore {
  readonly root: string;
  /** Creates the folders, empties tmp/ and loads state.json. Returns the rule when state.json was unusable. */
  open(): Promise<{ stateRule: string | null }>;
  state(): WebLayerStateFile;
  writeState(s: WebLayerStateFile): Promise<void>;
  /** True when blobs/<sha> exists (with exactly `size` bytes when given). */
  hasBlob(sha: string, size?: number): Promise<boolean>;
  /** Streams `chunks` into blobs/<sha>; size and hash must match exactly. `onBytes` sees every accepted chunk. */
  putBlob(
    sha: string,
    size: number,
    chunks: AsyncIterable<Uint8Array> | Iterable<Uint8Array>,
    opts?: { signal?: AbortSignal; onBytes?: (n: number) => void },
  ): Promise<void>;
  /** The blob's bytes after their hash matched; throws CorruptBlobError otherwise (missing included). */
  readVerified(sha: string): Promise<Buffer>;
  layer(id: string): Promise<LayerBytes | null>;
  putLayer(id: string, bytes: LayerBytes): Promise<void>;
  layerIds(): Promise<string[]>;
  /** Deletes every layer not in `keep` and every blob no kept manifest references. */
  gc(keep: readonly string[]): Promise<{ layers: number; blobs: number }>;
}

export function createWebStore(root: string, fs: StoreFs = nodeFs): WebStore {
  const blobs = join(root, "blobs");
  const layers = join(root, "layers");
  const tmp = join(root, "tmp");
  let current: WebLayerStateFile = EMPTY_STATE;

  const blobPath = (sha: string): string => {
    if (!isSha256(sha)) throw new Error("bad blob name");
    return join(blobs, sha);
  };
  const layerDir = (id: string): string => {
    if (!isReleaseId(id)) throw new Error("bad layer id");
    return join(layers, id);
  };
  const tmpName = (base: string): string => `${base}.${randomBytes(4).toString("hex")}`;

  async function writeAtomic(target: string, data: Uint8Array): Promise<void> {
    const part = tmpName(target) + ".tmp";
    try {
      const fh = await fs.open(part, "w");
      try {
        await fh.writeFile(data);
        await fh.sync();
      } finally {
        await fh.close();
      }
      await fs.rename(part, target);
    } catch (e) {
      await fs.rm(part, { force: true }).catch(() => undefined);
      throw e;
    }
  }

  async function readLayer(id: string): Promise<LayerBytes | null> {
    try {
      const dir = layerDir(id);
      const manifest = await fs.readFile(join(dir, "release.json"));
      const sig = await fs.readFile(join(dir, "release.json.sig"));
      return { manifest, sig };
    } catch {
      return null;
    }
  }

  async function exists(path: string, size?: number): Promise<boolean> {
    try {
      const st = await fs.stat(path);
      return st.isFile() && (size === undefined || st.size === size);
    } catch {
      return false;
    }
  }

  return {
    root,
    async open() {
      await fs.mkdir(blobs, { recursive: true });
      await fs.mkdir(layers, { recursive: true });
      await fs.rm(tmp, { recursive: true, force: true });
      await fs.mkdir(tmp, { recursive: true });
      let rule: string | null = null;
      try {
        const raw: unknown = JSON.parse(await fs.readFile(join(root, "state.json"), "utf8"));
        const parsed = parseStateFile(raw);
        if (parsed) current = parsed;
        else rule = "state-invalid";
      } catch (e) {
        if (!isNoEnt(e)) rule = "state-unreadable";
      }
      if (rule !== null) current = EMPTY_STATE;
      return { stateRule: rule };
    },
    state: () => current,
    async writeState(s) {
      const checked = parseStateFile(s);
      if (!checked) throw new Error("refusing to write an invalid state");
      await writeAtomic(join(root, "state.json"), Buffer.from(JSON.stringify(checked) + "\n"));
      current = checked;
    },
    hasBlob: (sha, size) => exists(blobPath(sha), size),
    async putBlob(sha, size, chunks, opts = {}) {
      const target = blobPath(sha);
      const part = join(tmp, tmpName(sha) + ".part");
      const hash = createHash("sha256");
      let written = 0;
      let fh: nodeFs.FileHandle | null = null;
      let ok = false;
      try {
        try {
          fh = await fs.open(part, "w");
        } catch {
          throw new BlobWriteError("disk");
        }
        for await (const chunk of chunks) {
          if (opts.signal?.aborted) throw new BlobWriteError("aborted");
          written += chunk.byteLength;
          if (written > size) throw new BlobWriteError("mismatch");
          hash.update(chunk);
          try {
            await fh.write(chunk);
          } catch {
            throw new BlobWriteError("disk");
          }
          opts.onBytes?.(chunk.byteLength);
        }
        if (opts.signal?.aborted) throw new BlobWriteError("aborted");
        if (written !== size || hash.digest("hex") !== sha) throw new BlobWriteError("mismatch");
        try {
          await fh.sync();
          await fh.close();
          fh = null;
          await fs.rename(part, target);
        } catch {
          throw new BlobWriteError("disk");
        }
        ok = true;
      } finally {
        if (fh) await fh.close().catch(() => undefined);
        if (!ok) await fs.rm(part, { force: true }).catch(() => undefined);
      }
    },
    async readVerified(sha) {
      let bytes: Buffer;
      try {
        bytes = await fs.readFile(blobPath(sha));
      } catch {
        throw new CorruptBlobError(sha);
      }
      if (createHash("sha256").update(bytes).digest("hex") !== sha) throw new CorruptBlobError(sha);
      return bytes;
    },
    layer: readLayer,
    async putLayer(id, bytes) {
      const dir = layerDir(id);
      await fs.mkdir(dir, { recursive: true });
      await writeAtomic(join(dir, "release.json"), bytes.manifest);
      await writeAtomic(join(dir, "release.json.sig"), bytes.sig);
    },
    async layerIds() {
      const names = await fs.readdir(layers).catch(() => [] as string[]);
      return names.filter((n) => isReleaseId(n)).sort();
    },
    async gc(keep) {
      const kept = new Set(keep.filter((k) => isReleaseId(k)));
      const referenced = new Set<string>();
      let removedLayers = 0;
      for (const name of await fs.readdir(layers).catch(() => [] as string[])) {
        if (isReleaseId(name) && kept.has(name)) {
          const bytes = await readLayer(name);
          const parsed = bytes ? parseManifest(bytes.manifest) : null;
          if (parsed?.ok)
            for (const sha of uniqueBlobs(parsed.manifest).keys()) referenced.add(sha);
          continue;
        }
        await fs.rm(join(layers, name), { recursive: true, force: true });
        removedLayers++;
      }
      let removedBlobs = 0;
      for (const name of await fs.readdir(blobs).catch(() => [] as string[])) {
        if (referenced.has(name)) continue;
        await fs.rm(join(blobs, name), { force: true });
        removedBlobs++;
      }
      return { layers: removedLayers, blobs: removedBlobs };
    },
  };
}
