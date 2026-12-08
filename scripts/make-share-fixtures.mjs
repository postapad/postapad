#!/usr/bin/env node
// Writes the share bundle corpus in fixtures/share/ (contract: docs/SHARE.md, fixtures/share/README.md):
// the source files in src/, the `pack` outputs in good/ (built from fixtures/share/cases.json) and the
// hand-made archives in good/ and bad/. It has its own small ZIP writer and uses node:crypto on purpose, so the
// TypeScript and Rust writers are checked against an independent implementation, not against themselves.
// Expected results in cases.json are written by hand; this script never writes them.
// Usage: node scripts/make-share-fixtures.mjs
import { createHash } from "node:crypto";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const root = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const base = join(root, "fixtures", "share");
const enc = (s) => Buffer.from(s, "utf8");
const sha = (b) => createHash("sha256").update(b).digest("hex");

function crc32(buf) {
  let c = ~0;
  for (const b of buf) {
    c ^= b;
    for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
  }
  return ~c >>> 0;
}

/** DOS words of a `YYYY-MM-DDTHH:MM:SSZ` stamp, field by field. */
function dos(created) {
  const n = (a, b) => Number(created.slice(a, b));
  return {
    date: ((n(0, 4) - 1980) << 9) | (n(5, 7) << 5) | n(8, 10),
    time: (n(11, 13) << 11) | (n(14, 16) << 5) | (n(17, 19) >> 1),
  };
}

/**
 * STORE zip. Entry options for broken archives: `method`, `size` (declared uncompressed size), `crc`,
 * `localOf` (central entry points at the local header of an earlier entry).
 */
function zip(entries, created) {
  const { date, time } = dos(created);
  const locals = [];
  const offsets = [];
  let off = 0;
  for (const e of entries) {
    const name = enc(e.name);
    const h = Buffer.alloc(30);
    h.writeUInt32LE(0x04034b50, 0);
    h.writeUInt16LE(20, 4);
    h.writeUInt16LE(0x0800, 6);
    h.writeUInt16LE(e.method ?? 0, 8);
    h.writeUInt16LE(time, 10);
    h.writeUInt16LE(date, 12);
    h.writeUInt32LE(e.crc ?? crc32(e.data), 14);
    h.writeUInt32LE(e.data.length, 18);
    h.writeUInt32LE(e.size ?? e.data.length, 22);
    h.writeUInt16LE(name.length, 26);
    offsets.push(off);
    if (e.localOf === undefined) {
      locals.push(h, name, e.data);
      off += 30 + name.length + e.data.length;
    }
  }
  const central = [];
  let cdSize = 0;
  entries.forEach((e, i) => {
    const name = enc(e.name);
    const h = Buffer.alloc(46);
    h.writeUInt32LE(0x02014b50, 0);
    h.writeUInt16LE(20, 4);
    h.writeUInt16LE(20, 6);
    h.writeUInt16LE(0x0800, 8);
    h.writeUInt16LE(e.method ?? 0, 10);
    h.writeUInt16LE(time, 12);
    h.writeUInt16LE(date, 14);
    h.writeUInt32LE(e.crc ?? crc32(e.data), 16);
    h.writeUInt32LE(e.data.length, 20);
    h.writeUInt32LE(e.size ?? e.data.length, 24);
    h.writeUInt16LE(name.length, 28);
    h.writeUInt32LE(e.localOf === undefined ? offsets[i] : offsets[e.localOf], 42);
    central.push(h, name);
    cdSize += 46 + name.length;
  });
  const end = Buffer.alloc(22);
  end.writeUInt32LE(0x06054b50, 0);
  end.writeUInt16LE(entries.length, 8);
  end.writeUInt16LE(entries.length, 10);
  end.writeUInt32LE(cdSize, 12);
  end.writeUInt32LE(off, 16);
  return Buffer.concat([...locals, ...central, end]);
}

const CREATED = "2026-12-08T10:00:00Z";
const GENERATOR = "postapad-web 0.0.0";
const README = readFileSync(join(base, "README.txt"));
const ID = (n) => `01JFD3R00000000000000000${String(n).padStart(2, "0")}`;
const stamp = "2026-12-05T13:30:00+09:00";
const note = (id, title, body, eol = "\n", bom = "") =>
  enc(
    bom +
      [
        "---",
        `id: ${id}`,
        `created: ${stamp}`,
        `updated: ${stamp}`,
        "postapad: 1",
        "---",
        `# ${title}`,
        "",
        body,
        "",
      ].join(eol),
  );

// ---- source files (byte-exact inputs of the pack cases) ----
const src = {
  "src/shopping.md": note(ID(1), "Shopping ideas", "- [ ] milk\n- [x] bread"),
  "src/meeting-crlf.md": note(
    ID(2),
    "주간 회의",
    "- [ ] [안건] 예산\r\n\r\n---\r\nnot frontmatter",
    "\r\n",
  ),
  "src/sketch.png": Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0, 0, 0, 0]),
  "src/labels.json": enc(
    '{\n  "version": 1,\n  "labels": [\n    { "name": "안건", "color": "blue" }\n  ]\n}\n',
  ),
  "src/bom-lower-id.md": note(ID(3).toLowerCase(), "BOM note", "Text with a BOM.", "\n", "\ufeff"),
};
for (const [rel, data] of Object.entries(src)) {
  mkdirSync(dirname(join(base, rel)), { recursive: true });
  writeFileSync(join(base, rel), data);
}

// ---- manifest writer (spec: keys in order, 2-space indent, LF, final newline) ----
const item = (path, data, head) => ({ ...head, path, size: data.length, sha256: sha(data) });
const manifest = (m) =>
  enc(
    JSON.stringify(
      {
        format: "postapad-share",
        version: 1,
        created: CREATED,
        generator: GENERATOR,
        notes: [],
        attachments: [],
        vaultFiles: [],
        ...m,
      },
      null,
      2,
    ) + "\n",
  );
const bundle = (m, files, extraEntries = []) =>
  zip(
    [
      { name: "postapad-share.json", data: Buffer.isBuffer(m) ? m : manifest(m) },
      { name: "README.txt", data: README },
      ...files.map(([name, data]) => ({ name, data })),
      ...extraEntries,
    ],
    CREATED,
  );
const out = {};

// ---- pack cases: built from cases.json, exactly as a writer must ----
const cases = JSON.parse(readFileSync(join(base, "cases.json"), "utf8"));
for (const c of cases.pack) {
  const read = (f) => readFileSync(join(base, f));
  const notes = c.input.notes.map((n) => [n.path, read(n.source), { id: n.id }]);
  const atts = (c.input.attachments ?? []).map((a) => [
    a.path,
    read(a.source),
    { noteId: a.noteId },
  ]);
  const vault = (c.input.vaultFiles ?? []).map((f) => [f.path, read(f.source), {}]);
  const m = enc(
    JSON.stringify(
      {
        format: "postapad-share",
        version: 1,
        created: c.input.created,
        generator: c.input.generator,
        notes: notes.map(([p, d, h]) => item(p, d, h)),
        attachments: atts.map(([p, d, h]) => item(p, d, h)),
        vaultFiles: vault.map(([p, d, h]) => item(p, d, h)),
      },
      null,
      2,
    ) + "\n",
  );
  out[c.output] = zip(
    [
      { name: "postapad-share.json", data: m },
      { name: "README.txt", data: README },
      ...[...notes, ...atts, ...vault].map(([name, data]) => ({ name, data })),
    ],
    c.input.created,
  );
}

const shop = src["src/shopping.md"];
const meet = src["src/meeting-crlf.md"];

// ---- good, open only ----
out["good/unknown-keys.zip"] = bundle(
  {
    notes: [{ ...item("Shopping ideas.md", shop, { id: ID(1) }), title: "Shopping ideas" }],
    comment: "keys a reader does not know are ignored",
  },
  [["Shopping ideas.md", shop]],
  [{ name: "extra.txt", data: enc("not listed in the manifest\n") }],
);
out["good/plain.zip"] = zip(
  [
    { name: "Shopping ideas.md", data: shop },
    { name: "work/주간 회의.md", data: meet },
  ],
  CREATED,
);

// ---- bad: the whole file is refused ----
out["bad/not-a-zip.zip"] = enc("This is not a ZIP file.\n");
out["bad/truncated.zip"] = out["good/basic.zip"].subarray(0, out["good/basic.zip"].length - 10);
out["bad/deflated.zip"] = zip(
  [{ name: "postapad-share.json", data: Buffer.alloc(16), method: 8, size: 100_000_000 }],
  CREATED,
);
{
  const b = Buffer.from(out["good/basic.zip"]);
  const at = b.indexOf(enc("milk"));
  b[at] ^= 0x20; // "milk" -> "Milk": the CRC no longer matches
  out["bad/crc-mismatch.zip"] = b;
}
out["bad/overlapping.zip"] = zip(
  [
    { name: "a.md", data: shop },
    { name: "a.md", data: shop, localOf: 0 },
  ],
  CREATED,
);
out["bad/duplicate-entry.zip"] = zip(
  [
    { name: "a.md", data: shop },
    { name: "a.md", data: meet },
  ],
  CREATED,
);
const raw = (text) => bundle(enc(text), []);
out["bad/manifest-not-json.zip"] = raw("{ format: postapad-share }\n");
out["bad/manifest-duplicate-key.zip"] = raw(
  '{\n  "format": "postapad-share",\n  "version": 1,\n  "version": 1,\n  "created": "2026-12-08T10:00:00Z",\n  "generator": "x"\n}\n',
);
out["bad/manifest-array.zip"] = raw("[]\n");
out["bad/wrong-format.zip"] = bundle({ format: "postapad-export" }, []);
out["bad/newer-version.zip"] = bundle(
  { version: 2, notes: "a later version may change anything" },
  [],
);
out["bad/version-string.zip"] = bundle({ version: "1" }, []);
out["bad/notes-not-array.zip"] = bundle({ notes: {} }, []);
out["bad/created-missing.zip"] = raw(
  '{\n  "format": "postapad-share",\n  "version": 1,\n  "generator": "x"\n}\n',
);

// ---- bad: single items are refused, the rest is fine ----
const unsafe = ["../evil.md", "/abs.md", "C:/x.md", "a\\b.md", "./a.md", "a//b.md", "tab\there.md"];
out["bad/unsafe-paths.zip"] = bundle(
  {
    notes: [
      item("Shopping ideas.md", shop, { id: ID(1) }),
      ...unsafe.map((p, i) => item(p, note(ID(10 + i), "x", "x"), { id: ID(10 + i) })),
    ],
  },
  [["Shopping ideas.md", shop], ...unsafe.map((p, i) => [p, note(ID(10 + i), "x", "x")])],
);
out["bad/duplicates.zip"] = bundle(
  {
    notes: [
      item("a.md", shop, { id: ID(1) }),
      item("b.md", shop, { id: ID(1).toLowerCase() }),
      item("a.md", meet, { id: ID(2) }),
      item(`attachments/${ID(1)}/n.md`, note(ID(3), "x", "x"), { id: ID(3) }),
    ],
    attachments: [item(`attachments/${ID(1)}/n.md`, note(ID(3), "x", "x"), { noteId: ID(1) })],
  },
  [
    ["a.md", shop],
    ["b.md", shop],
    [`attachments/${ID(1)}/n.md`, note(ID(3), "x", "x")],
  ],
);
{
  const n5 = note(ID(6), "Other id", "The manifest says 05.");
  const bad = Buffer.from([0x2d, 0x2d, 0x2d, 0x0a, 0xff, 0xfe, 0x0a]);
  out["bad/integrity.zip"] = bundle(
    {
      notes: [
        item("ok.md", shop, { id: ID(1) }),
        { ...item("size.md", meet, { id: ID(2) }), size: meet.length + 1 },
        { ...item("hash.md", note(ID(3), "x", "x"), { id: ID(3) }), sha256: sha(enc("other")) },
        item("missing.md", note(ID(4), "x", "x"), { id: ID(4) }),
        item("other-id.md", n5, { id: ID(5) }),
        item("not-utf8.md", bad, { id: ID(7) }),
        item("no-id.md", enc("# No frontmatter\n"), { id: ID(8) }),
      ],
    },
    [
      ["ok.md", shop],
      ["size.md", meet],
      ["hash.md", note(ID(3), "x", "x")],
      ["other-id.md", n5],
      ["not-utf8.md", bad],
      ["no-id.md", enc("# No frontmatter\n")],
    ],
  );
}
{
  const png = src["src/sketch.png"];
  const labels = src["src/labels.json"];
  out["bad/entries.zip"] = bundle(
    {
      notes: [
        item("ok.md", shop, { id: ID(1) }),
        { id: ID(2), path: "no-hash.md", size: meet.length },
        { ...item("size-text.md", meet, { id: ID(3) }), size: String(meet.length) },
        { ...item("upper-hash.md", meet, { id: ID(4) }), sha256: sha(meet).toUpperCase() },
        item("not-ulid.md", meet, { id: "note-1" }),
        "not an object",
        item("notes.txt", meet, { id: ID(5) }),
        item(".hidden/a.md", meet, { id: ID(6) }),
      ],
      attachments: [
        item("attachments/x.png", png, { noteId: ID(1) }),
        item(`attachments/${ID(2)}/x.png`, png, { noteId: ID(1) }),
        item(`attachments/${ID(9)}/x.png`, png, { noteId: ID(9) }),
        item(`attachments/${ID(1)}/ok.png`, png, { noteId: ID(1) }),
      ],
      vaultFiles: [item("labels.json", labels, {}), item(".postapad/labels.json", labels, {})],
    },
    [
      ["ok.md", shop],
      ["notes.txt", meet],
      [".hidden/a.md", meet],
      ["attachments/x.png", png],
      [`attachments/${ID(9)}/x.png`, png],
      [`attachments/${ID(1)}/ok.png`, png],
      ["labels.json", labels],
      [".postapad/labels.json", labels],
    ],
  );
}

for (const [rel, data] of Object.entries(out)) {
  mkdirSync(dirname(join(base, rel)), { recursive: true });
  writeFileSync(join(base, rel), data);
}
console.log(
  `make-share-fixtures: wrote ${Object.keys(src).length + Object.keys(out).length} files.`,
);
