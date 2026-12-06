// ed25519 signature check of a web-layer manifest: `release.json.sig` over the exact bytes of `release.json`.
// node:crypto only. Every embedded key is tried; the keyId in the file is diagnostic and never selects a key.
import { verify } from "node:crypto";
import { keyIdOf, publicKeyOf, type WebKey } from "./keys";

export const MAX_SIG_BYTES = 4096;
const KEY_ID = /^[0-9a-f]{16}$/;
const BASE64 = /^[A-Za-z0-9+/]+={0,2}$/;

export type SignatureResult =
  | { readonly ok: true; readonly keyId: string }
  | {
      readonly ok: false;
      readonly rule: "sig-json" | "sig-alg" | "sig-length" | "no-key-matches" | "no-keys";
    };

export function verifySignature(
  manifestBytes: Uint8Array,
  sigBytes: Uint8Array,
  keys: readonly WebKey[],
): SignatureResult {
  if (keys.length === 0) return { ok: false, rule: "no-keys" };
  if (sigBytes.byteLength > MAX_SIG_BYTES) return { ok: false, rule: "sig-json" };
  let raw: unknown;
  try {
    raw = JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(sigBytes));
  } catch {
    return { ok: false, rule: "sig-json" };
  }
  if (typeof raw !== "object" || raw === null || Array.isArray(raw))
    return { ok: false, rule: "sig-json" };
  const { v, alg, keyId, sig } = raw as Record<string, unknown>;
  if (v !== 1 || typeof keyId !== "string" || !KEY_ID.test(keyId) || typeof sig !== "string")
    return { ok: false, rule: "sig-json" };
  if (alg !== "ed25519") return { ok: false, rule: "sig-alg" };
  if (sig.length !== 88 || !BASE64.test(sig)) return { ok: false, rule: "sig-length" };
  const signature = Buffer.from(sig, "base64");
  if (signature.byteLength !== 64) return { ok: false, rule: "sig-length" };
  for (const k of keys) {
    const key = publicKeyOf(k.spki);
    if (!key) continue;
    let good = false;
    try {
      good = verify(null, manifestBytes, key, signature);
    } catch {
      good = false;
    }
    if (good) return { ok: true, keyId: keyIdOf(key) };
  }
  return { ok: false, rule: "no-key-matches" };
}
