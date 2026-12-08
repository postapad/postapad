// Share bundle cross-check: the TypeScript writer and reader (packages/core/src/share) against the
// Rust ones (`postapad share pack --spec` and `postapad share open --json`) on the corpus in
// fixtures/share/cases.json (docs/SHARE.md).
//
//   node scripts/diff-share.mjs [--bin PATH]
//
// For every `pack` case both writers must give exactly the committed output bytes (and so each
// other's). For every `open` case, and every pack output, both readers must give the same result
// in the corpus shape (the explanatory `message` of a refused file is left out: it is English
// prose, not part of the contract). Without --bin or POSTAPAD_BIN the CLI is rebuilt first with
// `cargo build -p postapad-cli`. Exit code 1 on any difference.
//
// Encrypted bundles (the `age` section): both readers must give the expected outcome for every try on
// every file (written by both implementations), `share open` must see the same bundle inside, and each
// side must decrypt files the other side encrypts live (age encryption is randomised, so the committed
// files alone do not cover today's writers).
import { spawnSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { resolveCliBin } from "./lib/cli-bin.mjs";
import { loadCore } from "./lib/debug-json.mjs";
import { loadShareAge } from "./lib/share-age.mjs";

const ROOT = fileURLToPath(new URL("..", import.meta.url));
const BASE = join(ROOT, "fixtures", "share");

function parseArgs(argv) {
  const o = { bin: undefined };
  for (let i = 0; i < argv.length; i++) {
    if (argv[i] === "--bin") o.bin = argv[++i];
    else throw new Error(`unknown argument ${argv[i]}`);
  }
  return o;
}

/** JSON with object keys sorted, so key order never counts as a difference. */
function canonical(v) {
  if (Array.isArray(v)) return `[${v.map(canonical).join(",")}]`;
  if (v !== null && typeof v === "object")
    return `{${Object.keys(v)
      .sort()
      .map((k) => `${JSON.stringify(k)}:${canonical(v[k])}`)
      .join(",")}}`;
  return JSON.stringify(v);
}

const read = (rel) => new Uint8Array(readFileSync(join(BASE, rel)));

/** The TypeScript open result in the corpus shape of fixtures/share/README.md. */
function tsOpen(core, bytes) {
  const r = core.openShareBundle(bytes);
  if (r.status === "invalid") return { status: "invalid", error: r.error };
  if (r.kind === "plain") return { status: "ok", kind: "plain", files: r.files.map((f) => f.name) };
  return {
    status: "ok",
    kind: "bundle",
    created: r.manifest.created,
    generator: r.manifest.generator,
    notes: r.notes.map((n) => ({ path: n.path, id: n.id, verdict: n.verdict })),
    attachments: r.attachments.map((a) => ({ path: a.path, noteId: a.noteId, verdict: a.verdict })),
    vaultFiles: r.vaultFiles.map((f) => ({ path: f.path, verdict: f.verdict })),
    unlisted: r.unlisted,
  };
}

function rustOpen(bin, file, keyArgs = []) {
  const r = spawnSync(bin, ["share", "open", "--json", ...keyArgs, file], { encoding: "utf8" });
  if (r.error) throw r.error;
  if (r.status !== 0 && r.status !== 1 && r.status !== 3)
    throw new Error(`postapad share open ${file} failed (exit ${r.status}): ${r.stderr}`);
  const v = JSON.parse(r.stdout);
  delete v.message;
  delete v.encrypted;
  return v;
}

/** Key files for a try (`passphrase`, `identities` as identity strings) and the CLI options naming them. */
function keyArgs(tmp, t) {
  const a = [];
  if (t.passphrase !== undefined) {
    const f = join(tmp, "passphrase.txt");
    writeFileSync(f, t.passphrase, "utf8");
    a.push("--passphrase-file", f);
  }
  if (t.identities !== undefined && t.identities.length > 0) {
    const f = join(tmp, "identities.txt");
    writeFileSync(f, `${t.identities.join("\n")}\n`, "utf8");
    a.push("-i", f);
  }
  return a;
}

/** `ok:<sha256 of the plain bytes>` or the error code. */
async function tsDecrypt(core, age, data, t) {
  try {
    const keys = {};
    if (t.passphrase !== undefined) keys.passphrase = t.passphrase;
    if (t.identities !== undefined) keys.identities = t.identities;
    return `ok:${core.sha256Hex(await age.decryptShareBundle(data, keys))}`;
  } catch (e) {
    if (e instanceof age.ShareAgeError) return e.code;
    throw e;
  }
}

function rustDecrypt(bin, file, args) {
  const r = spawnSync(bin, ["share", "decrypt", "--json", ...args, file], { encoding: "utf8" });
  if (r.error) throw r.error;
  if (r.status !== 0 && r.status !== 3)
    throw new Error(`postapad share decrypt ${file} failed (exit ${r.status}): ${r.stderr}`);
  const v = JSON.parse(r.stdout);
  return v.status === "ok" ? `ok:${v.sha256}` : v.error;
}

function rustEncrypt(bin, plainFile, out, args) {
  const r = spawnSync(bin, ["share", "encrypt", plainFile, "-o", out, ...args], {
    encoding: "utf8",
  });
  if (r.status !== 0) throw new Error(`postapad share encrypt failed: ${r.stderr}`);
  return new Uint8Array(readFileSync(out));
}

/** The `age` cases and a live round trip each way; returns the number of checks. */
async function checkAge(core, bin, cases, tmp, failures) {
  const age = await loadShareAge();
  const keys = cases.ageKeys;
  const identity = (name) => keys[name]?.identity ?? name;
  let checked = 0;
  for (const c of cases.age ?? []) {
    const data = read(c.file);
    const want = c.plain === undefined ? undefined : `ok:${core.sha256Hex(read(c.plain))}`;
    let opened = false;
    for (const [n, t0] of c.tries.entries()) {
      const t = { ...t0, identities: t0.identities?.map(identity) };
      const args = keyArgs(tmp, t);
      const ts = await tsDecrypt(core, age, data, t);
      const rust = rustDecrypt(bin, join(BASE, c.file), args);
      const expect = t.expect === "ok" ? want : t.expect;
      if (ts !== expect)
        failures.push(`age/${c.id}/try ${n}: TypeScript gives ${ts}, want ${expect}`);
      if (rust !== expect)
        failures.push(`age/${c.id}/try ${n}: Rust gives ${rust}, want ${expect}`);
      if (t.expect === "ok" && !opened) {
        opened = true;
        const a = canonical(tsOpen(core, read(c.plain)));
        const b = canonical(rustOpen(bin, join(BASE, c.file), args));
        if (a !== b) failures.push(`age/${c.id}: share open of the encrypted file differs`);
      }
      checked++;
    }
  }
  const plainFile = join(BASE, "good", "basic.zip");
  const plain = read("good/basic.zip");
  const pass = "주간 회의 비밀번호 2026";
  const locks = [
    [{ passphrase: pass, workFactor: 10 }, ["--work-factor", "10"], { passphrase: pass }],
    [
      { recipients: [keys.alice.recipient, keys.bob.recipient] },
      ["-r", keys.alice.recipient, "-r", keys.bob.recipient],
      { identities: [keys.bob.identity] },
    ],
    [
      { recipients: [keys.carol.recipient] },
      ["-r", keys.carol.recipient],
      { identities: [keys.carol.identity] },
    ],
  ];
  for (const [i, [lock, rustLock, open]] of locks.entries()) {
    const args = keyArgs(tmp, open);
    const tsFile = join(tmp, `ts-${i}.age`);
    writeFileSync(tsFile, await age.encryptShareBundle(plain, lock));
    const want = `ok:${core.sha256Hex(plain)}`;
    const r = rustDecrypt(bin, tsFile, args);
    if (r !== want) failures.push(`age/live ${i}: Rust cannot open the TypeScript file: ${r}`);
    const passArgs = lock.passphrase === undefined ? [] : keyArgs(tmp, { passphrase: pass });
    const rustBytes = rustEncrypt(bin, plainFile, join(tmp, `rust-${i}.age`), [
      ...rustLock,
      ...passArgs,
    ]);
    const t = await tsDecrypt(core, age, rustBytes, open);
    if (t !== want) failures.push(`age/live ${i}: TypeScript cannot open the Rust file: ${t}`);
    checked += 2;
  }
  return checked;
}

function main() {
  const args = parseArgs(process.argv.slice(2));
  const bin = resolveCliBin({ explicit: args.bin, root: ROOT });
  return loadCore().then(async (core) => {
    const cases = JSON.parse(readFileSync(join(BASE, "cases.json"), "utf8"));
    const tmp = mkdtempSync(join(tmpdir(), "diff-share-"));
    const failures = [];
    let checked = 0;
    try {
      for (const c of cases.pack) {
        const input = c.input;
        const ts = core.writeShareBundle({
          created: input.created,
          generator: input.generator,
          notes: input.notes.map((n) => ({ id: n.id, path: n.path, data: read(n.source) })),
          attachments: (input.attachments ?? []).map((a) => ({
            noteId: a.noteId,
            path: a.path,
            data: read(a.source),
          })),
          vaultFiles: (input.vaultFiles ?? []).map((f) => ({ path: f.path, data: read(f.source) })),
        });
        const spec = join(tmp, `${c.id}.json`);
        const out = join(tmp, `${c.id}.zip`);
        const abs = (list) => (list ?? []).map((e) => ({ ...e, source: join(BASE, e.source) }));
        writeFileSync(
          spec,
          JSON.stringify({
            ...input,
            notes: abs(input.notes),
            attachments: abs(input.attachments),
            vaultFiles: abs(input.vaultFiles),
          }),
        );
        const r = spawnSync(bin, ["share", "pack", "--spec", spec, "-o", out], {
          encoding: "utf8",
        });
        if (r.status !== 0) {
          failures.push(`pack/${c.id}: postapad share pack failed: ${r.stderr.trim()}`);
          continue;
        }
        const rust = new Uint8Array(readFileSync(out));
        const want = read(c.output);
        const same = (a, b) => a.length === b.length && a.every((x, i) => x === b[i]);
        if (!same(ts, want))
          failures.push(`pack/${c.id}: TypeScript bytes differ from ${c.output}`);
        if (!same(rust, want)) failures.push(`pack/${c.id}: Rust bytes differ from ${c.output}`);
        if (!same(ts, rust)) failures.push(`pack/${c.id}: TypeScript and Rust bytes differ`);
        const t = canonical(tsOpen(core, rust));
        const u = canonical(rustOpen(bin, out));
        if (t !== u)
          failures.push(`pack/${c.id}: reopened results differ\n  ts:   ${t}\n  rust: ${u}`);
        checked++;
      }
      for (const c of cases.open) {
        const t = canonical(tsOpen(core, read(c.file)));
        const u = canonical(rustOpen(bin, join(BASE, c.file)));
        if (t !== u) failures.push(`open/${c.id}: results differ\n  ts:   ${t}\n  rust: ${u}`);
        checked++;
      }
      checked += await checkAge(core, bin, cases, tmp, failures);
    } finally {
      rmSync(tmp, { recursive: true, force: true });
    }
    for (const f of failures) console.error(`diff-share: ${f}`);
    if (failures.length > 0) {
      console.error(`diff-share: ${failures.length} difference(s) in ${checked} cases`);
      return 1;
    }
    console.log(
      `diff-share: TypeScript and Rust agree on ${checked} share bundle cases (encrypted ones included).`,
    );
    return 0;
  });
}

main().then(
  (code) => {
    process.exitCode = code;
  },
  (e) => {
    console.error(`diff-share: ${e instanceof Error ? e.message : String(e)}`);
    process.exitCode = 1;
  },
);
