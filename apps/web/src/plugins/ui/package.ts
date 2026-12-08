// Reads a plugin package (`<id>-<version>.postapad-plugin`, a zip) into memory: STORE and DEFLATE entries, inflated with
// the browser's DecompressionStream. Nothing is executed. Limits keep a hostile archive from filling memory; every
// entry name must be a plain bundle path. Not a general zip reader: no ZIP64, no encryption.
import { LIMITS, isBundlePath } from "@postapad/plugin-api";
import { toHex } from "@postapad/core";
import { ZipReadError, readZipArchive } from "../../io/zipRead";

/** Largest package file we open (compressed): bundle cap plus room for the manifest and zip overhead. */
export const MAX_PACKAGE_BYTES = LIMITS.bundleBytes + 2 * 1024 * 1024;
/** Uncompressed bytes of the whole package. */
const MAX_TOTAL = LIMITS.bundleBytes + LIMITS.manifestBytes + 1024 * 1024;
const MAX_ENTRIES = LIMITS.files + 8;

export type PackageErrorReason =
  "not-zip" | "unsupported" | "corrupt" | "too-large" | "bad-path" | "duplicate" | "no-manifest";

export class PackageError extends Error {
  constructor(readonly reason: PackageErrorReason) {
    super(`plugin package: ${reason}`);
    this.name = "PackageError";
  }
}

export interface PluginPackage {
  /** Bytes of `manifest.json`. */
  manifest: Uint8Array;
  /** Bytes of `signature`, when the package has one. */
  signature: Uint8Array | null;
  /** Every other file by path (the bundle files and optionally `LICENSE`). */
  files: Map<string, Uint8Array>;
  /** Size of the package file. */
  size: number;
  /** SHA-256 of the package file, lower-case hex. */
  sha256: string;
}

export const hex = toHex;

export async function sha256Hex(bytes: Uint8Array): Promise<string> {
  return hex(new Uint8Array(await crypto.subtle.digest("SHA-256", bytes as BufferSource)));
}

const REASONS: Record<ZipReadError["reason"], PackageErrorReason> = {
  "not-zip": "not-zip",
  unsupported: "unsupported",
  corrupt: "corrupt",
  "too-large": "too-large",
  "bad-name": "bad-path",
};

/** Reads and unpacks a package. Throws `PackageError`. */
export async function readPackage(bytes: Uint8Array): Promise<PluginPackage> {
  if (bytes.length > MAX_PACKAGE_BYTES) throw new PackageError("too-large");
  let entries;
  try {
    entries = await readZipArchive(
      bytes,
      { left: MAX_TOTAL },
      { maxEntries: MAX_ENTRIES, literalNames: true },
    );
  } catch (e) {
    if (e instanceof ZipReadError) throw new PackageError(REASONS[e.reason]);
    throw e;
  }
  const all = new Map<string, Uint8Array>();
  for (const { name, data } of entries) {
    if (!isBundlePath(name)) throw new PackageError("bad-path");
    if (all.has(name)) throw new PackageError("duplicate");
    all.set(name, data);
  }
  const manifest = all.get("manifest.json");
  if (!manifest) throw new PackageError("no-manifest");
  const signature = all.get("signature") ?? null;
  all.delete("manifest.json");
  all.delete("signature");
  return { manifest, signature, files: all, size: bytes.length, sha256: await sha256Hex(bytes) };
}
