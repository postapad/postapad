// Package signatures: ed25519 over the exact bytes of `manifest.json` (the manifest hashes every other file, so it
// covers the whole bundle). The `signature` file is `{"v":1,"alg":"ed25519","key":"<base64 raw public key>","sig":"<base64>"}`.
// The key id is the full SHA-256 of the raw key (64 hex characters): trust and the same-signer rule compare all of it,
// never a prefix (`shortKeyId` is for display only). A package counts as "signed by Postapad" only
// when its key id is in `POSTAPAD_PLUGIN_KEY_IDS`; any other valid signature gives the plugin a stable publisher key
// (updates must keep it) but still shows "Not verified". A signature that does not verify refuses the install.
import { POSTAPAD_PLUGIN_KEY_IDS } from "./trusted-keys";
import { hex } from "./package";

export type SignatureCheck =
  | { ok: true; signerKey: string | null; signedByPostapad: boolean }
  | { ok: false; reason: "malformed" | "bad-signature" | "unsupported" };

function fromBase64(text: string): Uint8Array | null {
  try {
    const bin = atob(text);
    return Uint8Array.from(bin, (c) => c.charCodeAt(0));
  } catch {
    return null;
  }
}

/** The key id: SHA-256 of the raw public key as 64 lower-case hex characters. */
export async function keyIdOf(rawKey: Uint8Array): Promise<string> {
  const d = new Uint8Array(await crypto.subtle.digest("SHA-256", rawKey as BufferSource));
  return hex(d);
}

/** The first 16 hex characters of a key id, for showing to people. Never compare this. */
export const shortKeyId = (id: string): string => id.slice(0, 16);

/** Verifies `signature` (null = unsigned) over the manifest bytes. */
export async function checkSignature(
  manifest: Uint8Array,
  signature: Uint8Array | null,
  trusted: readonly string[] = POSTAPAD_PLUGIN_KEY_IDS,
): Promise<SignatureCheck> {
  if (signature === null) return { ok: true, signerKey: null, signedByPostapad: false };
  let parsed: unknown;
  try {
    parsed = JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(signature));
  } catch {
    return { ok: false, reason: "malformed" };
  }
  const o = parsed as { v?: unknown; alg?: unknown; key?: unknown; sig?: unknown } | null;
  if (!o || typeof o !== "object" || o.v !== 1 || o.alg !== "ed25519") {
    return { ok: false, reason: "malformed" };
  }
  const key = typeof o.key === "string" ? fromBase64(o.key) : null;
  const sig = typeof o.sig === "string" ? fromBase64(o.sig) : null;
  if (key?.length !== 32 || sig?.length !== 64) {
    return { ok: false, reason: "malformed" };
  }
  let good: boolean;
  try {
    const k = await crypto.subtle.importKey(
      "raw",
      key as BufferSource,
      { name: "Ed25519" },
      false,
      ["verify"],
    );
    good = await crypto.subtle.verify(
      { name: "Ed25519" },
      k,
      sig as BufferSource,
      manifest as BufferSource,
    );
  } catch {
    // This browser has no ed25519: never fall back to treating the package as unsigned.
    return { ok: false, reason: "unsupported" };
  }
  if (!good) return { ok: false, reason: "bad-signature" };
  const id = await keyIdOf(key);
  return { ok: true, signerKey: id, signedByPostapad: trusted.includes(id) };
}
