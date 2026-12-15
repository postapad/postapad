// Shared by the plugin runtime tests: builds an installable package in memory.
import { fileHash } from "@postapad/plugin-api";
import type { InstallInput } from "./registry";

const enc = new TextEncoder();

export interface PackageOptions {
  id?: string;
  version?: string;
  permissions?: string[];
  net?: string[];
  netUser?: { id: string; label: string }[];
  api?: string;
  mainSource?: string;
  contributes?: Record<string, unknown>;
  signerKey?: string | null;
  signedByPostapad?: boolean;
}

export async function buildPackage(o: PackageOptions = {}): Promise<InstallInput> {
  const main = enc.encode(o.mainSource ?? "export function activate() {}");
  const manifest = {
    manifestVersion: 1,
    id: o.id ?? "test-plugin",
    name: { en: "Test plugin" },
    description: { en: "A plugin for tests" },
    version: o.version ?? "1.0.0",
    api: o.api ?? "1.0",
    publisher: "tests",
    license: "MIT",
    main: "main.js",
    permissions: o.permissions ?? ["notes.read", "storage"],
    net: o.net ?? [],
    ...(o.netUser ? { netUser: o.netUser } : {}),
    contributes: o.contributes ?? {},
    files: { "main.js": await fileHash(main) },
  };
  return {
    manifest: enc.encode(JSON.stringify(manifest)),
    files: new Map([["main.js", main]]),
    signerKey: o.signerKey ?? null,
    signedByPostapad: o.signedByPostapad ?? false,
  };
}
