// Builds plugin packages for the manager tests: a signed or unsigned zip made from a manifest and a main file.
import { fileHash } from "@postapad/plugin-api";
import { writeZip } from "@postapad/core";
import { keyIdOf } from "./signature";

const enc = new TextEncoder();
const b64 = (b: Uint8Array): string => btoa(String.fromCharCode(...b));

export interface TestPackage {
  bytes: Uint8Array;
  manifest: Uint8Array;
  keyId: string | null;
}

export interface TestPackageOptions {
  id?: string;
  version?: string;
  permissions?: string[];
  net?: string[];
  /** Sign with this key pair (raw public key is written into the signature file). */
  signWith?: CryptoKeyPair;
  /** Extra entries (name, bytes) written after the standard ones. */
  extra?: { name: string; data: Uint8Array }[];
  /** Replace main.js after the manifest was hashed (a tampered package). */
  tamperMain?: string;
}

export async function makeKeyPair(): Promise<CryptoKeyPair> {
  return await crypto.subtle.generateKey({ name: "Ed25519" }, true, ["sign", "verify"]);
}

export async function buildTestPackage(o: TestPackageOptions = {}): Promise<TestPackage> {
  const main = enc.encode("export function activate() {}");
  const manifest = enc.encode(
    JSON.stringify({
      manifestVersion: 1,
      id: o.id ?? "test-plugin",
      name: { en: "Test plugin" },
      description: { en: "A plugin for tests" },
      version: o.version ?? "1.0.0",
      api: "1.0",
      publisher: "tests",
      license: "MIT",
      main: "main.js",
      permissions: o.permissions ?? ["notes.read", "storage"],
      net: o.net ?? [],
      contributes: {},
      files: { "main.js": await fileHash(main) },
    }),
  );
  const entries = [
    { name: "manifest.json", data: manifest },
    { name: "main.js", data: o.tamperMain ? enc.encode(o.tamperMain) : main },
    ...(o.extra ?? []),
  ];
  let keyId: string | null = null;
  if (o.signWith) {
    const raw = new Uint8Array(await crypto.subtle.exportKey("raw", o.signWith.publicKey));
    const sig = new Uint8Array(
      await crypto.subtle.sign({ name: "Ed25519" }, o.signWith.privateKey, manifest),
    );
    keyId = await keyIdOf(raw);
    entries.push({
      name: "signature",
      data: enc.encode(JSON.stringify({ v: 1, alg: "ed25519", key: b64(raw), sig: b64(sig) })),
    });
  }
  return { bytes: writeZip(entries), manifest, keyId };
}
