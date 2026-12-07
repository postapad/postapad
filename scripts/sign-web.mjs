// Signs the web release manifest for the desktop shell's web-layer updates.
//
//   node scripts/sign-web.mjs <site-dir> [--keys apps/electron/web-keys.json] [--out web-sig]
//
// 1. WEB_SIGNING_KEY empty: print a notice and exit 0 (the deploy goes out unsigned).
// 2. Otherwise every file in <site-dir> except release.json and release.json.sig must match the
//    `files` table of release.json (same set, size, sha256); any difference exits 1.
// 3. ed25519 over the exact bytes of release.json (node:crypto, no dependency), written to
//    <out>/release.json.sig as {"v":1,"alg":"ed25519","keyId":...,"sig":...}.
// 4. The new signature is verified against the public keys in web-keys.json; no match (wrong
//    secret) or no keys exits 1.
// The key is read from the environment only and is never printed.
import {
  createHash,
  createPrivateKey,
  createPublicKey,
  sign as cryptoSign,
  verify as cryptoVerify,
} from "node:crypto";
import { mkdirSync, readFileSync, readdirSync, statSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

const here = dirname(fileURLToPath(import.meta.url));
const DEFAULT_KEYS = join(here, "..", "apps", "electron", "web-keys.json");
const MANIFEST = "release.json";
const SIGNATURE = "release.json.sig";

const sha256Hex = (bytes) => createHash("sha256").update(bytes).digest("hex");

/** First 16 hex of sha256(raw 32-byte public key). */
export function keyIdOf(publicKey) {
  const raw = publicKey.export({ format: "der", type: "spki" }).subarray(-32);
  return sha256Hex(raw).slice(0, 16);
}

/** Signature file text for the exact release.json bytes. */
export function signRelease(releaseBytes, privateKey) {
  if (privateKey.asymmetricKeyType !== "ed25519") throw new Error("the key is not an ed25519 key");
  const sig = cryptoSign(null, releaseBytes, privateKey).toString("base64");
  const keyId = keyIdOf(createPublicKey(privateKey));
  return JSON.stringify({ v: 1, alg: "ed25519", keyId, sig }) + "\n";
}

/** The public keys listed in web-keys.json ([{ id, spki, role }]) as KeyObjects. */
export function loadPublicKeys(text) {
  const list = JSON.parse(text);
  if (!Array.isArray(list)) throw new Error("web-keys.json must be a list");
  return list.map((k) =>
    createPublicKey({ key: Buffer.from(String(k.spki), "base64"), format: "der", type: "spki" }),
  );
}

/** True when the signature file verifies over the bytes with any of the keys. */
export function verifySignature(releaseBytes, sigText, publicKeys) {
  let sig;
  try {
    const parsed = JSON.parse(sigText);
    if (parsed.v !== 1 || parsed.alg !== "ed25519" || typeof parsed.sig !== "string") return false;
    sig = Buffer.from(parsed.sig, "base64");
  } catch {
    return false;
  }
  return publicKeys.some((k) => cryptoVerify(null, releaseBytes, k, sig));
}

function listFiles(dir, base = dir) {
  const out = [];
  for (const name of readdirSync(dir).sort()) {
    const full = join(dir, name);
    if (statSync(full).isDirectory()) out.push(...listFiles(full, base));
    else
      out.push(
        full
          .slice(base.length + 1)
          .split("\\")
          .join("/"),
      );
  }
  return out;
}

/** Problems between the files in the site directory and the `files` table of release.json. */
export function checkFiles(siteDir, releaseBytes) {
  let manifest;
  try {
    manifest = JSON.parse(releaseBytes.toString("utf8"));
  } catch {
    return ["release.json is not valid JSON"];
  }
  const table = manifest?.files;
  if (!table || typeof table !== "object" || Array.isArray(table)) {
    return ["release.json has no files table"];
  }
  const problems = [];
  const present = listFiles(siteDir).filter((p) => p !== MANIFEST && p !== SIGNATURE);
  const listed = new Set(Object.keys(table));
  for (const p of present) {
    if (!listed.has(p)) problems.push(`not listed in release.json: ${p}`);
  }
  for (const p of listed) {
    if (!present.includes(p)) {
      problems.push(`listed but missing: ${p}`);
      continue;
    }
    const bytes = readFileSync(join(siteDir, p));
    if (bytes.byteLength !== table[p]?.size) problems.push(`size differs: ${p}`);
    else if (sha256Hex(bytes) !== table[p]?.sha256) problems.push(`hash differs: ${p}`);
  }
  return problems;
}

/** Runs the signing step. Returns the exit code; messages go to the given writers. */
export function run(argv, env, out = console.log, err = console.error) {
  let siteDir = null;
  let keysPath = DEFAULT_KEYS;
  let outDir = "web-sig";
  for (let i = 0; i < argv.length; i++) {
    if (argv[i] === "--keys") keysPath = argv[++i];
    else if (argv[i] === "--out") outDir = argv[++i];
    else if (!siteDir) siteDir = argv[i];
  }
  if (!siteDir || !keysPath || !outDir) {
    err("usage: sign-web.mjs <site-dir> [--keys <web-keys.json>] [--out <dir>]");
    return 2;
  }

  let releaseBytes;
  try {
    releaseBytes = readFileSync(join(siteDir, MANIFEST));
  } catch {
    err("release.json not found in the site directory");
    return 1;
  }
  const problems = checkFiles(siteDir, releaseBytes);
  if (problems.length > 0) {
    err(`The site does not match release.json (${problems.length} problem(s)):`);
    for (const p of problems.slice(0, 20)) err(`  ${p}`);
    return 1;
  }

  const pem = (env.WEB_SIGNING_KEY ?? "").trim();
  if (pem === "") {
    out("::notice::WEB_SIGNING_KEY is not set: the web layer is deployed unsigned.");
    return 0;
  }

  let privateKey;
  try {
    privateKey = createPrivateKey(pem);
  } catch {
    err("WEB_SIGNING_KEY is not a valid private key");
    return 1;
  }
  let sigText;
  try {
    sigText = signRelease(releaseBytes, privateKey);
  } catch (e) {
    err(
      e instanceof Error && e.message === "the key is not an ed25519 key"
        ? e.message
        : "signing failed",
    );
    return 1;
  }

  let publicKeys;
  try {
    publicKeys = loadPublicKeys(readFileSync(keysPath, "utf8"));
  } catch {
    err("web-keys.json is missing or malformed");
    return 1;
  }
  if (!verifySignature(releaseBytes, sigText, publicKeys)) {
    err(
      "The signature does not verify against web-keys.json (wrong signing key or empty key list).",
    );
    return 1;
  }

  mkdirSync(outDir, { recursive: true });
  writeFileSync(join(outDir, SIGNATURE), sigText);
  out(`signed release.json with key ${JSON.parse(sigText).keyId}`);
  return 0;
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  process.exit(run(process.argv.slice(2), process.env));
}
