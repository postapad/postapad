// Builds a signed "next" web-layer release from a built dist/web, for tests only.
// The keys it signs with are the test keys in apps/electron/test/fixtures (never used for releases).
//
// Output (in --out): the copied web build with postapad-version set to --version, one extra asset,
// files.json and release.json (schema 2, hashes of the final bytes) and release.json.sig (ed25519).
//
//   node apps/electron/scripts/make-test-release.mjs --out <dir> --key <private.pem>
//     [--src <dist/web>] [--version 999.0.0] [--min-shell n] [--tamper <path>] [--broken-boot]
//
// --tamper flips one byte of <path> after the manifest is written, so the signature still verifies
// but the file no longer matches its recorded hash. --broken-boot replaces the page with one that
// loads a script which throws, so the app never sends "booted".
import { createHash, createPrivateKey, createPublicKey, sign } from "node:crypto";
import {
  cpSync,
  existsSync,
  readFileSync,
  readdirSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { dirname, join, relative, resolve, sep } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

const here = dirname(fileURLToPath(import.meta.url));
const DEFAULT_SRC = join(here, "..", "dist", "web");
const EXTRA_ASSET = "test-extra.txt";
const BROKEN_BOOT = "broken-boot.js";
const SEMVER = /^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)$/;
const sha256 = (bytes) => createHash("sha256").update(bytes).digest("hex");

export function parseArgs(argv) {
  const opts = {
    out: null,
    key: null,
    src: DEFAULT_SRC,
    version: "999.0.0",
    minShell: 4,
    tamper: null,
    brokenBoot: false,
  };
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    const value = () => {
      const v = argv[++i];
      if (v === undefined) throw new Error(`${arg} needs a value`);
      return v;
    };
    switch (arg) {
      case "--out":
        opts.out = value();
        break;
      case "--key":
        opts.key = value();
        break;
      case "--src":
        opts.src = value();
        break;
      case "--version":
        opts.version = value();
        break;
      case "--min-shell":
        opts.minShell = Number(value());
        break;
      case "--tamper":
        opts.tamper = value();
        break;
      case "--broken-boot":
        opts.brokenBoot = true;
        break;
      default:
        throw new Error(`unknown option ${arg}`);
    }
  }
  if (!opts.out) throw new Error("--out <dir> is required");
  if (!opts.key) throw new Error("--key <private.pem> is required");
  return opts;
}

// Every file under dir as a forward-slash path relative to dir.
function listFiles(dir) {
  const found = [];
  const walk = (d) => {
    for (const name of readdirSync(d)) {
      const full = join(d, name);
      if (statSync(full).isDirectory()) walk(full);
      else found.push(relative(dir, full).split(sep).join("/"));
    }
  };
  walk(dir);
  return found.sort();
}

export function makeTestRelease(opts) {
  const { out, key, src, version, minShell, tamper, brokenBoot } = opts;
  if (!SEMVER.test(version)) throw new Error(`--version must be plain semver, got ${version}`);
  if (!Number.isInteger(minShell) || minShell < 1 || minShell > 1000) {
    throw new Error("--min-shell must be an integer 1..1000");
  }
  const source = resolve(src);
  if (!existsSync(join(source, "index.html")) || !existsSync(join(source, "release.json"))) {
    throw new Error(`${source} is not a built web layer (run the web build and prepare-web first)`);
  }
  const outDir = resolve(out);
  if (outDir === source || outDir.startsWith(source + sep)) {
    throw new Error("--out must not be the source directory or inside it");
  }
  const privateKey = createPrivateKey(readFileSync(key));
  if (privateKey.asymmetricKeyType !== "ed25519") throw new Error("--key must be an ed25519 key");

  // The source release.json supplies commit, built, notes and the CSP hash of the real build.
  const base = JSON.parse(readFileSync(join(source, "release.json"), "utf8"));
  rmSync(outDir, { recursive: true, force: true });
  cpSync(source, outDir, { recursive: true });

  // 1. Page: new version meta; optionally a page whose only script throws.
  const indexPath = join(outDir, "index.html");
  let html = readFileSync(indexPath, "utf8");
  const versionMeta = /<meta name="postapad-version" content="[^"]*"/;
  if (!versionMeta.test(html)) throw new Error("index.html has no postapad-version meta");
  html = html.replace(versionMeta, `<meta name="postapad-version" content="${version}"`);
  if (brokenBoot) {
    html = html.replace(/<script\b[^>]*>[\s\S]*?<\/script>/g, "");
    html = html.replace("</head>", `<script src="${BROKEN_BOOT}"></script></head>`);
    writeFileSync(
      join(outDir, BROKEN_BOOT),
      'throw new Error("postapad test fixture: broken boot");\n',
    );
  }
  writeFileSync(indexPath, html);

  // 2. One extra asset.
  writeFileSync(join(outDir, EXTRA_ASSET), `Postapad test release ${version}\n`);

  // 3. files.json: every served file except itself and the release manifest (same shape as prepare-web).
  const isManifest = (p) => p === "release.json" || p === "release.json.sig";
  const served = listFiles(outDir).filter((p) => p !== "files.json" && !isManifest(p));
  const files = served.map((p) => ({
    path: p,
    sha256: sha256(readFileSync(join(outDir, p))),
  }));
  writeFileSync(join(outDir, "files.json"), JSON.stringify(files));

  // 4. release.json schema 2 with the hashes and sizes of the final bytes.
  const manifestFiles = {};
  let total = 0;
  for (const p of listFiles(outDir).filter((x) => !isManifest(x))) {
    const bytes = readFileSync(join(outDir, p));
    manifestFiles[p] = { sha256: sha256(bytes), size: bytes.byteLength };
    total += bytes.byteLength;
  }
  const cspSha256 =
    base.cspSha256 ??
    sha256(html.match(/<meta http-equiv="Content-Security-Policy" content="([^"]*)"/)?.[1] ?? "");
  const release = {
    schema: 2,
    app: "postapad",
    version,
    commit: base.commit,
    built: base.built,
    size: total,
    minShell,
    shellApi: base.shellApi ?? 4,
    cspSha256,
    files: manifestFiles,
    notes: base.notes ?? [],
  };
  const releaseBytes = Buffer.from(JSON.stringify(release, null, 2) + "\n");
  writeFileSync(join(outDir, "release.json"), releaseBytes);

  // 5. release.json.sig over the exact bytes written above.
  const publicRaw = createPublicKey(privateKey)
    .export({ format: "der", type: "spki" })
    .subarray(-32);
  const keyId = sha256(publicRaw).slice(0, 16);
  const signature = sign(null, releaseBytes, privateKey).toString("base64");
  writeFileSync(
    join(outDir, "release.json.sig"),
    JSON.stringify({ v: 1, alg: "ed25519", keyId, sig: signature }) + "\n",
  );

  // 6. Tamper last, so the recorded hash is the one before the change.
  if (tamper) {
    const target = tamper.split("\\").join("/");
    if (!manifestFiles[target]) throw new Error(`--tamper ${tamper} is not a file of the release`);
    const path = join(outDir, target);
    const bytes = readFileSync(path);
    if (bytes.byteLength === 0) throw new Error(`--tamper ${tamper} is empty`);
    bytes[0] ^= 0x01;
    writeFileSync(path, bytes);
  }

  return { outDir, release, keyId, fileCount: Object.keys(manifestFiles).length };
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  try {
    const { outDir, release, keyId, fileCount } = makeTestRelease(parseArgs(process.argv.slice(2)));
    console.log(
      `test release ${release.version} written to ${outDir} (${fileCount} files, keyId ${keyId})`,
    );
  } catch (error) {
    console.error(error.message);
    process.exit(1);
  }
}
