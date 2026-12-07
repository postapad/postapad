// Generates the two ed25519 web-layer signing keys (active and standby) for the key ceremony.
//
//   node scripts/web-signing-keygen.mjs --out <directory outside any git repository>
//
// Writes postapad-web-<role>-<keyId>.pem (PKCS#8, mode 0600) and prints public data only: the
// role, the SPKI (base64), the fingerprint, and the JSON for apps/electron/web-keys.json.
// A private key is never printed.
import { createHash, generateKeyPairSync } from "node:crypto";
import { existsSync, mkdirSync, realpathSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { pathToFileURL } from "node:url";

const ROLES = ["active", "standby"];

/** The git working tree (or bare repo) that contains the path, or null. */
export function enclosingRepo(path) {
  let dir = resolve(path);
  while (!existsSync(dir)) dir = dirname(dir);
  dir = realpathSync(dir);
  for (;;) {
    if (existsSync(join(dir, ".git"))) return dir;
    const parent = dirname(dir);
    if (parent === dir) return null;
    dir = parent;
  }
}

/** One key pair: PEM text of the private key plus its public descriptors. */
export function generateKey(role) {
  const { publicKey, privateKey } = generateKeyPairSync("ed25519");
  const spkiDer = publicKey.export({ format: "der", type: "spki" });
  const keyId = createHash("sha256").update(spkiDer.subarray(-32)).digest("hex").slice(0, 16);
  return {
    role,
    id: keyId,
    spki: spkiDer.toString("base64"),
    fingerprint: `sha256:${keyId.match(/.{4}/g).join(" ")}`,
    pem: privateKey.export({ format: "pem", type: "pkcs8" }),
  };
}

/** Creates both keys under outDir; returns the public lines to print. */
export function ceremony(outDir) {
  const repo = enclosingRepo(outDir);
  if (repo) throw new Error(`--out must be outside any git repository (inside ${repo})`);
  mkdirSync(outDir, { recursive: true });
  const keys = ROLES.map(generateKey);
  const lines = [];
  for (const k of keys) {
    const file = join(outDir, `postapad-web-${k.role}-${k.id}.pem`);
    writeFileSync(file, k.pem, { mode: 0o600, flag: "wx" });
    lines.push(`${k.role}: ${k.fingerprint}`, `  spki: ${k.spki}`, `  file: ${file}`);
  }
  lines.push(
    "web-keys.json:",
    JSON.stringify(keys.map((k) => ({ id: k.id, spki: k.spki, role: k.role }))),
  );
  return lines;
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  const i = process.argv.indexOf("--out");
  if (i < 0 || !process.argv[i + 1]) {
    console.error("usage: web-signing-keygen.mjs --out <directory outside any git repository>");
    process.exit(2);
  }
  try {
    for (const line of ceremony(resolve(process.argv[i + 1]))) console.log(line);
  } catch (e) {
    console.error(e instanceof Error ? e.message : "key generation failed");
    process.exit(1);
  }
}
