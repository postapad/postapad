// Which layer the app:// handler serves: the newer of the embedded layer and the stored `active` one, after the stored
// one passed every start check (signature with a current key, manifest, id, not failed, shell policy, blobs present).
import type { WebKey } from "./keys";
import {
  compareRelease,
  parseManifest,
  uniqueBlobs,
  unservableExtension,
  type ReleaseManifestV2,
} from "./manifest";
import { verifySignature } from "./signature";
import type { WebStore } from "./store";

export interface ShellPolicy {
  /** SHELL_API of this shell. */
  readonly shellApi: number;
  /** sha256 hex of the CSP this shell sends (`cspHeader()`). */
  readonly cspSha256: string;
  readonly keys: readonly WebKey[];
}

export type StoredCheck =
  | {
      readonly ok: true;
      readonly id: string;
      readonly manifest: ReleaseManifestV2;
      readonly manifestBytes: Buffer;
    }
  | { readonly ok: false; readonly id: string; readonly rule: string };

/** Why a verified manifest cannot run on this shell (installer required); null when it can. */
export function shellRefusal(
  manifest: ReleaseManifestV2,
  shell: Pick<ShellPolicy, "shellApi" | "cspSha256">,
): "min-shell" | "csp" | "extension" | null {
  if (manifest.minShell > shell.shellApi) return "min-shell";
  if (manifest.cspSha256 !== shell.cspSha256) return "csp";
  if (unservableExtension(manifest) !== null) return "extension";
  return null;
}

/** Every check of a stored layer before it may be served. Fail closed: the first broken rule is returned. */
export async function verifyStoredLayer(
  store: Pick<WebStore, "layer" | "hasBlob">,
  id: string,
  failed: readonly string[],
  shell: ShellPolicy,
): Promise<StoredCheck> {
  const bad = (rule: string): StoredCheck => ({ ok: false, id, rule });
  if (failed.includes(id)) return bad("failed");
  const bytes = await store.layer(id);
  if (!bytes) return bad("layer-missing");
  const sig = verifySignature(bytes.manifest, bytes.sig, shell.keys);
  if (!sig.ok) return bad(sig.rule);
  const parsed = parseManifest(bytes.manifest);
  if (!parsed.ok) return bad(`manifest-${parsed.rule}`);
  if (parsed.id !== id) return bad("id-mismatch");
  const refusal = shellRefusal(parsed.manifest, shell);
  if (refusal) return bad(refusal);
  for (const [sha, size] of uniqueBlobs(parsed.manifest)) {
    if (!(await store.hasBlob(sha, size))) return bad("blob-missing");
  }
  return { ok: true, id, manifest: parsed.manifest, manifestBytes: bytes.manifest };
}

export type Choice =
  | {
      readonly serve: "embedded";
      readonly reason: "no-active" | "invalid" | "embedded-newer" | "equal";
    }
  | { readonly serve: "stored"; readonly reason: "stored-newer" };

/** Newer of embedded and stored; equal → embedded (it shipped with this shell); a failed check → embedded. */
export function chooseLayer(
  embedded: { readonly version: string },
  stored: StoredCheck | null,
): Choice {
  if (!stored) return { serve: "embedded", reason: "no-active" };
  if (!stored.ok) return { serve: "embedded", reason: "invalid" };
  const d = compareRelease(stored.manifest, embedded);
  if (d > 0) return { serve: "stored", reason: "stored-newer" };
  return { serve: "embedded", reason: d === 0 ? "equal" : "embedded-newer" };
}
