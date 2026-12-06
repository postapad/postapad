// Where the app:// handler reads a layer's files from (fs): the embedded layer (dist/web + files.json) or a stored,
// verified layer whose every read is hashed before it is served.
import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { fileEntry, isSha256, servedPaths, type ReleaseManifestV2 } from "./manifest";
import type { WebStore } from "./store";

export interface LayerSource {
  /** null = embedded. */
  readonly id: string | null;
  readonly version: string;
  /** Paths this layer serves (relative to its root, as in files.json / the manifest). */
  readonly listed: ReadonlySet<string>;
  /** The file's bytes; a stored layer throws CorruptBlobError when a blob no longer matches its hash. */
  read(path: string): Promise<Buffer>;
}

export interface EmbeddedSource extends LayerSource {
  readonly id: null;
  /** sha256 → first path with that content (for copying instead of downloading). */
  readonly hashes: ReadonlyMap<string, string>;
}

type ReadFile = (path: string) => Promise<Buffer>;

/** Reads `<root>/files.json` and the version from `<root>/release.json` ("0.0.0" when absent or unreadable). */
export async function embeddedSource(
  root: string,
  read: ReadFile = (p) => readFile(p),
): Promise<EmbeddedSource> {
  const raw: unknown = JSON.parse((await read(join(root, "files.json"))).toString("utf8"));
  if (!Array.isArray(raw)) throw new Error("files.json is not a list");
  const listed = new Set<string>();
  const hashes = new Map<string, string>();
  for (const entry of raw as unknown[]) {
    if (typeof entry !== "object" || entry === null) continue;
    const { path, sha256 } = entry as Record<string, unknown>;
    if (typeof path !== "string") continue;
    listed.add(path);
    if (isSha256(sha256) && !hashes.has(sha256)) hashes.set(sha256, path);
  }
  let version = "0.0.0";
  try {
    const rel: unknown = JSON.parse((await read(join(root, "release.json"))).toString("utf8"));
    const v = (rel as { version?: unknown } | null)?.version;
    if (typeof v === "string") version = v;
  } catch {
    // no release.json (development build): the lowest version, so any signed layer is newer
  }
  return {
    id: null,
    version,
    listed,
    hashes,
    read: (path) => {
      if (!listed.has(path)) return Promise.reject(new Error("not listed"));
      return read(join(root, path));
    },
  };
}

/**
 * A verified stored layer. `release.json` is served from the exact signed bytes; every other file from its blob,
 * hashed on each read (`store.readVerified`).
 */
export function storedSource(
  store: Pick<WebStore, "readVerified">,
  id: string,
  manifest: ReleaseManifestV2,
  manifestBytes: Buffer,
): LayerSource {
  const listed = new Set([...servedPaths(manifest), "release.json"]);
  return {
    id,
    version: manifest.version,
    listed,
    read: (path) => {
      if (path === "release.json") return Promise.resolve(Buffer.from(manifestBytes));
      const f = listed.has(path) ? fileEntry(manifest, path) : undefined;
      if (!f) return Promise.reject(new Error("not listed"));
      return store.readVerified(f.sha256);
    },
  };
}
