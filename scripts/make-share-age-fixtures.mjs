#!/usr/bin/env node
// Writes the encrypted share bundles in fixtures/share/age/ (contract: docs/SHARE.md "Encrypted bundles",
// fixtures/share/README.md). Half are written by the TypeScript writer (packages/core/src/share/age.ts) and
// half by the Rust one (`postapad share encrypt`), so each reader is checked against the other writer; the
// bad files are edits of good ones. Keys come from `ageKeys` in fixtures/share/cases.json. age encryption is
// randomised: running this again gives different bytes with the same meaning. Expected results in
// cases.json are written by hand; this script never writes them.
// Usage: node scripts/make-share-age-fixtures.mjs [--bin PATH]
import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { resolveCliBin } from "./lib/cli-bin.mjs";
import { loadShareAge } from "./lib/share-age.mjs";

const root = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const base = join(root, "fixtures", "share");
const out = join(base, "age");

/** Korean passphrase: checks that both sides use the UTF-8 bytes as given (no normalization). */
const P_KO = "주간 회의 비밀번호 2026";
/** A passphrase in the shape of the generated ones. */
const P_GEN = "7k3mq-x9p2d-h4tnv-a8wzc";
const FAST = 10;

const args = process.argv.slice(2);
const explicit = args[0] === "--bin" ? args[1] : undefined;
const bin = resolveCliBin({ explicit, root });
const keys = JSON.parse(readFileSync(join(base, "cases.json"), "utf8")).ageKeys;
const read = (rel) => new Uint8Array(readFileSync(join(base, rel)));
const tmp = mkdtempSync(join(tmpdir(), "share-age-"));

function rust(plainRel, name, lockArgs, passphrase) {
  const a = ["share", "encrypt", join(base, plainRel), "-o", join(out, name), ...lockArgs];
  if (passphrase !== undefined) {
    const f = join(tmp, "pass.txt");
    writeFileSync(f, passphrase, "utf8");
    a.push("--passphrase-file", f);
  }
  const r = spawnSync(bin, a, { encoding: "utf8" });
  if (r.status !== 0) throw new Error(`postapad ${a.join(" ")}: ${r.stderr}`);
  return read(`age/${name}`);
}

/** Header lines (text) and the rest (nonce + payload) of a binary age file. */
function split(bytes) {
  const s = Buffer.from(bytes).toString("latin1");
  const end = s.indexOf("\n--- ") + 1;
  const macEnd = s.indexOf("\n", end) + 1;
  return {
    lines: s.slice(0, end).split("\n").slice(0, -1),
    mac: s.slice(end, macEnd),
    rest: s.slice(macEnd),
  };
}
const join3 = ({ lines, mac, rest }) => Buffer.from(`${lines.join("\n")}\n${mac}${rest}`, "latin1");

try {
  const age = await loadShareAge();
  mkdirSync(out, { recursive: true });
  const ts = async (plainRel, name, lock) => {
    const bytes = await age.encryptShareBundle(read(plainRel), lock);
    writeFileSync(join(out, name), bytes);
    return bytes;
  };

  const tsPass = await ts("good/basic.zip", "ts-passphrase.zip.age", {
    passphrase: P_KO,
    workFactor: FAST,
  });
  const rustPass = rust(
    "good/minimal.zip",
    "rust-passphrase.zip.age",
    ["--work-factor", String(FAST)],
    P_GEN,
  );
  await ts("good/minimal.zip", "ts-default.zip.age", { passphrase: P_GEN });
  const tsX = await ts("good/basic.zip", "ts-x25519.zip.age", {
    recipients: [keys.alice.recipient, keys.bob.recipient],
  });
  const rustX = rust("good/basic.zip", "rust-x25519.zip.age", [
    "-r",
    keys.alice.recipient,
    "-r",
    keys.bob.recipient,
  ]);
  await ts("good/minimal.zip", "ts-pq.zip.age", { recipients: [keys.carol.recipient] });
  rust("good/basic.zip", "rust-pq.zip.age", [
    "-r",
    keys.carol.recipient,
    "-r",
    keys.dave.recipient,
  ]);
  const armored = age.armor.encode(
    await age.encryptShareBundle(read("good/minimal.zip"), { passphrase: P_KO, workFactor: FAST }),
  );
  writeFileSync(join(out, "ts-armored.age"), armored, "utf8");

  // Work factor 21 written into a Rust passphrase file (the MAC no longer matches; readers refuse first).
  const wf = split(rustPass);
  wf.lines = wf.lines.map((l) => (l.startsWith("-> scrypt ") ? l.replace(/ 10$/, " 21") : l));
  writeFileSync(join(out, "bad-work-factor.zip.age"), join3(wf));

  // A passphrase stanza next to an X25519 stanza (age forbids it).
  const mixed = split(tsPass);
  const x = split(tsX).lines;
  const xAt = x.findIndex((l) => l.startsWith("-> X25519 "));
  mixed.lines.splice(3, 0, x[xAt], x[xAt + 1]);
  writeFileSync(join(out, "bad-mixed.zip.age"), join3(mixed));

  writeFileSync(join(out, "bad-truncated.zip.age"), tsPass.subarray(0, tsPass.length - 20));

  const tampered = Uint8Array.from(rustX);
  tampered[tampered.length - 200] ^= 0x01;
  writeFileSync(join(out, "bad-tampered.zip.age"), tampered);

  const mac = split(tsPass);
  mac.mac = `--- ${mac.mac[4] === "A" ? "B" : "A"}${mac.mac.slice(5)}`;
  writeFileSync(join(out, "bad-mac.zip.age"), join3(mac));

  writeFileSync(
    join(out, "bad-v2.age"),
    "age-encryption.org/v2\n-> X25519 AAAA\nAAAA\n--- AAAA\n",
    "latin1",
  );
  console.log(`make-share-age-fixtures: wrote fixtures/share/age/ (${bin})`);
} finally {
  rmSync(tmp, { recursive: true, force: true });
}
