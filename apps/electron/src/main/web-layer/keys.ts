// Public ed25519 keys that may sign a web layer. The production list is compiled into the main bundle (inside the
// fuse-protected app.asar) from apps/electron/web-keys.json. Test keys are used only when main says so: an
// unpackaged app with POSTAPAD_WEB_TEST_KEYS=1.
import { createHash, createPublicKey, type KeyObject } from "node:crypto";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import productionKeyList from "../../../web-keys.json";

export interface WebKey {
  /** First 16 hex of sha256(raw 32-byte public key). */
  readonly id: string;
  /** Base64 of the DER SubjectPublicKeyInfo. */
  readonly spki: string;
  readonly role: "active" | "standby";
}

export const MAX_KEYS = 2;
const BASE64 = /^[A-Za-z0-9+/]+={0,2}$/;

/** The ed25519 public key of a base64 SPKI; null when it is not one. */
export function publicKeyOf(spki: string): KeyObject | null {
  if (spki.length === 0 || spki.length > 200 || !BASE64.test(spki)) return null;
  try {
    const key = createPublicKey({ key: Buffer.from(spki, "base64"), format: "der", type: "spki" });
    return key.asymmetricKeyType === "ed25519" ? key : null;
  } catch {
    return null;
  }
}

/** First 16 hex of sha256 over the raw 32-byte ed25519 public key. */
export function keyIdOf(key: KeyObject): string {
  const x = key.export({ format: "jwk" }).x ?? "";
  return createHash("sha256").update(Buffer.from(x, "base64url")).digest("hex").slice(0, 16);
}

/** Validates a key list (`[{ id, spki, role }]`, at most 2). Fail closed: any bad entry → null. */
export function parseKeyList(raw: unknown): WebKey[] | null {
  if (!Array.isArray(raw) || raw.length > MAX_KEYS) return null;
  const keys: WebKey[] = [];
  for (const entry of raw as unknown[]) {
    if (typeof entry !== "object" || entry === null) return null;
    const { id, spki, role } = entry as Record<string, unknown>;
    if (typeof spki !== "string" || (role !== "active" && role !== "standby")) return null;
    const key = publicKeyOf(spki);
    if (!key || id !== keyIdOf(key)) return null;
    if (keys.some((k) => k.id === id)) return null;
    keys.push({ id, spki, role });
  }
  return keys;
}

/** The keys embedded in this shell. An invalid list is a build error; at run time it trusts nothing. */
export function productionKeys(): WebKey[] {
  return parseKeyList(productionKeyList) ?? [];
}

/** A WebKey from a public key file: SPKI PEM, or base64 of the SPKI DER. Null when it is not an ed25519 key. */
export function webKeyFromText(text: string, role: WebKey["role"]): WebKey | null {
  let key: KeyObject | null;
  const trimmed = text.trim();
  if (trimmed.startsWith("-----BEGIN PUBLIC KEY-----")) {
    try {
      key = createPublicKey({ key: trimmed, format: "pem" });
    } catch {
      return null;
    }
    if (key.asymmetricKeyType !== "ed25519") return null;
  } else {
    key = publicKeyOf(trimmed);
  }
  if (!key) return null;
  const spki = key.export({ format: "der", type: "spki" }).toString("base64");
  return { id: keyIdOf(key), spki, role };
}

/** The test keys `web-test-a.pub` (active) and `web-test-b.pub` (standby) from `dir`; missing files are skipped. */
export function testKeys(
  dir: string,
  read: (path: string) => string = (p) => readFileSync(p, "utf8"),
): WebKey[] {
  const out: WebKey[] = [];
  for (const [name, role] of [
    ["web-test-a.pub", "active"],
    ["web-test-b.pub", "standby"],
  ] as const) {
    let text: string;
    try {
      text = read(join(dir, name));
    } catch {
      continue;
    }
    const key = webKeyFromText(text, role);
    if (key) out.push(key);
  }
  return out;
}

/**
 * The keys this run trusts: test keys only in an unpackaged app with POSTAPAD_WEB_TEST_KEYS=1 (they replace the
 * production list), otherwise the production list.
 */
export function trustedKeys(opts: {
  packaged: boolean;
  env: Readonly<Record<string, string | undefined>>;
  testKeyDir: string;
  read?: (path: string) => string;
}): WebKey[] {
  if (!opts.packaged && opts.env.POSTAPAD_WEB_TEST_KEYS === "1")
    return testKeys(opts.testKeyDir, opts.read);
  return productionKeys();
}
