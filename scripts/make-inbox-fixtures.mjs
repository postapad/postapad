#!/usr/bin/env node
// Writes fixtures/inbox/envelopes.json, the sealed message envelope vectors of docs/INBOX.md section 5.
// It is an independent writer: the envelope header, the age v1 X25519 stanzas, the header MAC and the
// STREAM payload are built here from node:crypto primitives (X25519, HKDF-SHA-256, HMAC-SHA-256,
// ChaCha20-Poly1305) with fixed keys, file keys, ephemeral secrets and nonces, so every byte is reproducible
// and the age libraries used by the bot host and the plugin are checked against code that is not theirs.
// Running it again writes the same file. Command and hint cases (commands.json, hints.json) are written by
// hand; this script never touches them.
// Usage: node scripts/make-inbox-fixtures.mjs [--check]
import {
  createCipheriv,
  createHash,
  createHmac,
  createPrivateKey,
  createPublicKey,
  diffieHellman,
  hkdfSync,
} from "node:crypto";
import { readFileSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const root = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const outFile = join(root, "fixtures", "inbox", "envelopes.json");

// ---- small helpers -------------------------------------------------------------------------------

const sha256 = (s) => createHash("sha256").update(s, "utf8").digest();
const hex = (b) => Buffer.from(b).toString("hex");
const b64 = (b) => Buffer.from(b).toString("base64").replace(/=+$/, "");
const hkdf = (ikm, salt, info) => Buffer.from(hkdfSync("sha256", ikm, salt, info, 32));

function chachaSeal(key, nonce, plain) {
  const c = createCipheriv("chacha20-poly1305", key, nonce, { authTagLength: 16 });
  const body = Buffer.concat([c.update(plain), c.final()]);
  return Buffer.concat([body, c.getAuthTag()]);
}

const PKCS8_X25519 = Buffer.from("302e020100300506032b656e04220420", "hex");
const SPKI_X25519 = Buffer.from("302a300506032b656e032100", "hex");
const privKey = (raw) =>
  createPrivateKey({ key: Buffer.concat([PKCS8_X25519, raw]), format: "der", type: "pkcs8" });
const pubKey = (raw) =>
  createPublicKey({ key: Buffer.concat([SPKI_X25519, raw]), format: "der", type: "spki" });
const publicOf = (secret) =>
  createPublicKey(privKey(secret)).export({ format: "der", type: "spki" }).subarray(-32);
const x25519 = (secret, pub) =>
  diffieHellman({ privateKey: privKey(secret), publicKey: pubKey(pub) });

// Bech32 (BIP 173 checksum, no length limit), as age uses it for keys.
const BECH32 = "qpzry9x8gf2tvdw0s3jn54khce6mua7l";
function polymod(values) {
  const gen = [0x3b6a57b2, 0x26508e6d, 0x1ea119fa, 0x3d4233dd, 0x2a1462b3];
  let chk = 1;
  for (const v of values) {
    const top = chk >>> 25;
    chk = ((chk & 0x1ffffff) << 5) ^ v;
    for (let i = 0; i < 5; i++) if ((top >>> i) & 1) chk ^= gen[i];
  }
  return chk >>> 0;
}
function bech32(hrp, bytes) {
  const data = [];
  let acc = 0;
  let bits = 0;
  for (const b of bytes) {
    acc = (acc << 8) | b;
    bits += 8;
    while (bits >= 5) {
      bits -= 5;
      data.push((acc >>> bits) & 31);
    }
  }
  if (bits > 0) data.push((acc << (5 - bits)) & 31);
  const expand = [...hrp].map((c) => c.charCodeAt(0) >>> 5);
  expand.push(0, ...[...hrp].map((c) => c.charCodeAt(0) & 31));
  const mod = polymod([...expand, ...data, 0, 0, 0, 0, 0, 0]) ^ 1;
  const check = [0, 1, 2, 3, 4, 5].map((i) => (mod >>> (5 * (5 - i))) & 31);
  return hrp + "1" + [...data, ...check].map((d) => BECH32[d]).join("");
}

// ULID text (26 Crockford base32 characters) -> 16 bytes, big-endian.
const CROCKFORD = "0123456789ABCDEFGHJKMNPQRSTVWXYZ";
function ulidBytes(id) {
  let n = 0n;
  for (const c of id) {
    const v = CROCKFORD.indexOf(c);
    if (v < 0) throw new Error(`bad ULID ${id}`);
    n = (n << 5n) | BigInt(v);
  }
  if (n >> 128n) throw new Error(`ULID overflows: ${id}`);
  const out = Buffer.alloc(16);
  for (let i = 15; i >= 0; i--) {
    out[i] = Number(n & 0xffn);
    n >>= 8n;
  }
  return out;
}

// ---- age v1 (https://age-encryption.org/v1), X25519 recipients only ----------------------------------

function ageEncrypt({ fileKey, stanzas, payloadNonce, plain }) {
  let header = "age-encryption.org/v1\n";
  for (const { recipient, ephemeralSecret } of stanzas) {
    const share = publicOf(ephemeralSecret);
    const shared = x25519(ephemeralSecret, recipient);
    const wrapKey = hkdf(shared, Buffer.concat([share, recipient]), "age-encryption.org/v1/X25519");
    const body = chachaSeal(wrapKey, Buffer.alloc(12), fileKey);
    header += `-> X25519 ${b64(share)}\n${b64(body)}\n`;
  }
  header += "---";
  const mac = createHmac("sha256", hkdf(fileKey, Buffer.alloc(0), "header"))
    .update(header, "latin1")
    .digest();
  header += ` ${b64(mac)}\n`;
  if (plain.length > 64 * 1024) throw new Error("one STREAM chunk only");
  const payloadKey = hkdf(fileKey, payloadNonce, "payload");
  const chunkNonce = Buffer.alloc(12);
  chunkNonce[11] = 1; // counter 0, last chunk
  const chunk = chachaSeal(payloadKey, chunkNonce, plain);
  return { header, bytes: Buffer.concat([Buffer.from(header, "latin1"), payloadNonce, chunk]) };
}

// ---- envelope (docs/INBOX.md section 5) ---------------------------------------------------------

const MAGIC = Buffer.from("PPIN", "ascii");
function envelope(id, ageBytes, { version = 1, flags = 0 } = {}) {
  return Buffer.concat([MAGIC, Buffer.from([version, flags]), ulidBytes(id), ageBytes]);
}

// ---- inputs ---------------------------------------------------------------------------------------

/** Test devices: secrets are SHA-256 of a fixed label. Never use these keys for anything else. */
const DEVICE_LABELS = { A: "laptop", B: "phone", C: "tablet (not a recipient)" };
const devices = {};
for (const [name, label] of Object.entries(DEVICE_LABELS)) {
  const secret = sha256(`postapad inbox test device ${name}`);
  const pub = publicOf(secret);
  devices[name] = {
    label,
    secretHex: hex(secret),
    publicHex: hex(pub),
    identity: bech32("age-secret-key-", secret).toUpperCase(),
    recipient: bech32("age", pub),
  };
}
const fixed = (label, n) => sha256(`postapad inbox vector ${label}`).subarray(0, n);

const message = (id, extra) => JSON.stringify({ v: 1, id, source: "telegram", ...extra });

const GOOD = [
  {
    id: "one-device-korean",
    note: "One recipient; Korean text with an /add target.",
    messageId: "01KCFX3Z8Q7W2N4R6T8V0Y2B4D",
    recipients: ["A"],
    plain: message("01KCFX3Z8Q7W2N4R6T8V0Y2B4D", {
      received: "2026-12-14T09:30:00Z",
      sent: "2026-12-14T09:29:58Z",
      lang: "ko",
      text: "/add 주간 회의\n우유 사기",
      command: { kind: "add", target: { group: null, note: "주간 회의" }, body: "우유 사기" },
    }),
  },
  {
    id: "two-devices-crlf",
    note: "Two recipients (stanza order A, B); CRLF and a --- line in the body.",
    messageId: "01KCFX4A0B1C2D3E4F5G6H7J8K",
    recipients: ["A", "B"],
    plain: message("01KCFX4A0B1C2D3E4F5G6H7J8K", {
      received: "2026-12-14T09:31:00Z",
      sent: "2026-12-14T09:31:00Z",
      lang: "en",
      text: "/new work/meetings/ Weekly sync\r\nAgenda\r\n---\r\nNotes",
      command: {
        kind: "new",
        group: "work/meetings",
        title: "Weekly sync",
        body: "Agenda\r\n---\r\nNotes",
      },
    }),
  },
  {
    id: "two-devices-plain-no-lang",
    note: "Two recipients in the other order (B, A); plain text, no language code.",
    messageId: "01KCFX5M9N8P7Q6R5S4T3V2W1X",
    recipients: ["B", "A"],
    plain: message("01KCFX5M9N8P7Q6R5S4T3V2W1X", {
      received: "2026-12-14T09:32:00Z",
      sent: "2026-12-14T09:31:59Z",
      lang: null,
      text: "Call the plumber about the kitchen tap",
      command: { kind: "plain", body: "Call the plumber about the kitchen tap" },
    }),
  },
  {
    id: "long-korean",
    note: "One recipient; 4096 characters of Korean text (12,288 UTF-8 bytes).",
    messageId: "01KCFX6Q2R3S4T5V6W7X8Y9Z0A",
    recipients: ["A"],
    plain: message("01KCFX6Q2R3S4T5V6W7X8Y9Z0A", {
      received: "2026-12-14T09:33:00Z",
      sent: "2026-12-14T09:33:00Z",
      lang: "ko",
      text: "가나다라".repeat(1024),
      command: { kind: "plain", body: "가나다라".repeat(1024) },
    }),
  },
];

/** Cases sealed correctly at the age level whose message content breaks a rule. */
const CONTENT_BAD = [
  {
    id: "inner-id-mismatch",
    note: "The sealed message names another id than the envelope header.",
    messageId: "01KCFX7B1C2D3E4F5G6H7J8K9M",
    recipients: ["A"],
    plain: message("01KCFX3Z8Q7W2N4R6T8V0Y2B4D", {
      received: "2026-12-14T09:34:00Z",
      sent: "2026-12-14T09:34:00Z",
      lang: "en",
      text: "swapped",
      command: { kind: "plain", body: "swapped" },
    }),
    expect: "envelope-mismatch",
  },
  {
    id: "inner-version-2",
    note: "The sealed message has v 2.",
    messageId: "01KCFX8C2D3E4F5G6H7J8K9M0N",
    recipients: ["A"],
    plain: JSON.stringify({ v: 2, id: "01KCFX8C2D3E4F5G6H7J8K9M0N", source: "telegram" }),
    expect: "unsupported-version",
  },
  {
    id: "inner-not-json",
    note: "The sealed bytes are not a JSON object.",
    messageId: "01KCFX9D3E4F5G6H7J8K9M0N1P",
    recipients: ["A"],
    plain: "not json",
    expect: "corrupt",
  },
  {
    id: "inner-missing-text",
    note: "The sealed message has no text key.",
    messageId: "01KCFXAE4F5G6H7J8K9M0N1P2Q",
    recipients: ["A"],
    plain: JSON.stringify({
      v: 1,
      id: "01KCFXAE4F5G6H7J8K9M0N1P2Q",
      source: "telegram",
      received: "2026-12-14T09:35:00Z",
      sent: "2026-12-14T09:35:00Z",
      lang: null,
      command: { kind: "plain", body: "" },
    }),
    expect: "corrupt",
  },
];

function seal(c) {
  const fileKey = fixed(`${c.id} file key`, 16);
  const payloadNonce = fixed(`${c.id} payload nonce`, 16);
  const stanzas = c.recipients.map((r) => ({
    device: r,
    recipient: Buffer.from(devices[r].publicHex, "hex"),
    ephemeralSecret: fixed(`${c.id} ephemeral ${r}`, 32),
  }));
  const plain = Buffer.from(c.plain, "utf8");
  const age = ageEncrypt({ fileKey, stanzas, payloadNonce, plain });
  const env = envelope(c.messageId, age.bytes);
  return {
    id: c.id,
    note: c.note,
    messageId: c.messageId,
    seal: {
      recipients: c.recipients,
      fileKeyHex: hex(fileKey),
      ephemeralSecretsHex: stanzas.map((s) => hex(s.ephemeralSecret)),
      payloadNonceHex: hex(payloadNonce),
      plain: c.plain,
    },
    ageHeader: age.header,
    envelopeHex: hex(env),
    sha256: hex(createHash("sha256").update(env).digest()),
  };
}

const good = GOOD.map(seal);
const opens = [];
for (const g of good) {
  for (const d of ["A", "B", "C"]) {
    opens.push({
      id: `${g.id}/${d}`,
      envelope: g.id,
      device: d,
      expect: g.seal.recipients.includes(d)
        ? { status: "ok", messageId: g.messageId, plain: g.seal.plain }
        : { status: "error", code: "wrong-key" },
    });
  }
}

const contentBad = CONTENT_BAD.map((c) => ({ ...seal(c), expectCode: c.expect }));
for (const c of contentBad) {
  opens.push({
    id: c.id,
    envelope: c.id,
    device: "A",
    expect: { status: "error", code: c.expectCode },
  });
}

// Byte edits of the first good envelope.
const base = Buffer.from(good[0].envelopeHex, "hex");
const headerLen = Buffer.byteLength(good[0].ageHeader, "latin1");
const edit = (f) => {
  const b = Buffer.from(base);
  return f(b) ?? b;
};
const EDITS = [
  ["empty", "Zero bytes.", Buffer.alloc(0), "not-envelope"],
  ["short-magic", "Three bytes of the magic.", base.subarray(0, 3), "not-envelope"],
  ["bad-magic", "First byte changed.", edit((b) => void (b[0] = 0x51)), "not-envelope"],
  ["version-2", "Version byte 2.", edit((b) => void (b[4] = 2)), "unsupported-version"],
  ["flags-set", "A reserved flag bit set.", edit((b) => void (b[5] = 1)), "unsupported-version"],
  [
    "header-only",
    "Magic, version and flags, then a cut message id.",
    base.subarray(0, 12),
    "corrupt",
  ],
  ["no-age", "A full header and nothing after it.", base.subarray(0, 22), "corrupt"],
  [
    "not-age",
    "A full header followed by text that is not an age file.",
    Buffer.concat([base.subarray(0, 22), Buffer.from("hello\n")]),
    "corrupt",
  ],
  [
    "stanza-tampered",
    "One byte of the wrapped file key changed (the stanza no longer opens for A, and A has no other).",
    edit((b) => {
      const at = base.indexOf("\n", 22 + 22 + 10) + 1; // first byte of the stanza body line
      b[at] = b[at] === 0x41 ? 0x42 : 0x41;
    }),
    "wrong-key",
  ],
  [
    "mac-tampered",
    "One character of the header MAC changed.",
    edit((b) => {
      const at = 22 + headerLen - 3;
      b[at] = b[at] === 0x41 ? 0x42 : 0x41;
    }),
    "corrupt",
  ],
  [
    "payload-tampered",
    "Last byte (tag) of the payload flipped.",
    edit((b) => void (b[b.length - 1] ^= 1)),
    "corrupt",
  ],
  ["payload-truncated", "Last 17 bytes cut.", base.subarray(0, base.length - 17), "corrupt"],
  [
    "payload-extended",
    "One byte appended after the last chunk.",
    Buffer.concat([base, Buffer.from([0])]),
    "corrupt",
  ],
];
const edits = EDITS.map(([id, note, bytes, code]) => ({ id, note, envelopeHex: hex(bytes), code }));
for (const e of edits) {
  opens.push({ id: e.id, envelope: e.id, device: "A", expect: { status: "error", code: e.code } });
}

const doc = {
  contract: "docs/INBOX.md section 5 (envelope version 1)",
  generator: "node scripts/make-inbox-fixtures.mjs",
  devices,
  sealed: good,
  sealedBadContent: contentBad,
  edited: edits,
  synthetic: [
    {
      id: "too-large",
      note: "Any envelope of 65,537 bytes or more, whatever its content.",
      size: 65537,
      expect: { status: "error", code: "too-large" },
    },
  ],
  open: opens,
};

const text = JSON.stringify(doc, null, 2) + "\n";
if (process.argv.includes("--check")) {
  const now = readFileSync(outFile, "utf8");
  if (now !== text) {
    console.error(
      "fixtures/inbox/envelopes.json is stale: run node scripts/make-inbox-fixtures.mjs",
    );
    process.exit(1);
  }
  console.log("fixtures/inbox/envelopes.json is up to date.");
} else {
  writeFileSync(outFile, text);
  console.log(`wrote ${outFile}: ${good.length} sealed, ${opens.length} open cases`);
}
