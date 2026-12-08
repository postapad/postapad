#!/usr/bin/env node
// Reference generator of the history ledger vectors in fixtures/ledger/ (contract: docs/LEDGER.md).
// Deterministic: fixed ids, times and texts; only node: built-ins. Every expected report is written
// here by hand next to the tamper step that makes the case; this script never runs a verifier.
//
//   node scripts/ledger-vectors.mjs           rewrite fixtures/ledger/
//   node scripts/ledger-vectors.mjs --check   exit 1 when the committed files differ
import { createHash } from "node:crypto";
import { mkdirSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

export const ZERO_HASH = "0".repeat(64);
export const LEDGER = "01JFQ0A1B2C3D4E5F6G7H8J9KM";
const OTHER_LEDGER = "01JFQ0Z9Y8X7W6V5T4S3R2Q1PN";
const NOTE_A = "01JFQ1AAAAAAAAAAAAAAAAAAAA";
const NOTE_B = "01JFQ1BBBBBBBBBBBBBBBBBBBB";
const NOTE_C = "01JFQ1CCCCCCCCCCCCCCCCCCCC";
/** 2026-01-01T00:00:00Z; entry n is written n minutes later. */
const T0 = 1767225600000;

/** SHA-256 as lowercase hex of a string's UTF-8 bytes (or of raw bytes). */
export function sha256Hex(data) {
  return createHash("sha256").update(data).digest("hex");
}

const TEXT = {
  a1: "# Groceries\n\n- [ ] milk\n",
  a2: "# Groceries\n\n- [x] milk\n- [ ] eggs\n",
  a3: "# Groceries\n\n- [x] milk\n- [x] eggs\n- [ ] bread\n",
  a5: "# Groceries\n\n- [ ] milk\n- [ ] tea\n",
  // Byte-exact on purpose: BOM, CRLF, Korean, no final newline.
  b1: "﻿---\r\nid: 01JFQ1BBBBBBBBBBBBBBBBBBBB\r\npostapad: 1\r\n---\r\n회의 메모\r\n- 다음 주 화요일",
  b2: "Imported again after the purge.\n",
  c1: "A revision written outside the app.\n",
};

function line(seq, at, kind, note, rev, sha, author, prev) {
  return `PL1 ${seq} ${at} ${kind} ${note} ${rev} ${sha} ${author} ${prev}`;
}

/** Builds a valid chain: a genesis line, then one line per event. */
function chain(events, ledgerId = LEDGER) {
  const lines = [line(0, T0, "genesis", ledgerId, "-", "-", "-", ZERO_HASH)];
  events.forEach((e, i) => {
    const seq = i + 1;
    const sha = e.sha ?? (e.text === undefined ? "-" : sha256Hex(e.text));
    const prev = sha256Hex(lines[i]);
    lines.push(
      line(seq, e.at ?? T0 + seq * 60000, e.kind, e.note, e.rev ?? "-", sha, e.author ?? "-", prev),
    );
  });
  return lines;
}

const fields = (l) => l.split(" ");
/** Replaces field `index` (0 = `PL1`, 8 = prev hash) of a line, without rehashing anything. */
function setField(l, index, value) {
  const f = fields(l);
  f[index] = value;
  return f.join(" ");
}
const renumber = (lines) => lines.map((l, i) => setField(l, 1, String(i)));
const bytesOf = (lines, tail = "") => lines.map((l) => `${l}\n`).join("") + tail;
const headOf = (lines, seq) => ({ seq, entryHash: sha256Hex(lines[seq]) });
const atOf = (lines, seq) => Number(fields(lines[seq])[2]);
function receipt(lines, seq, ledgerId = LEDGER) {
  const iso = new Date(atOf(lines, seq)).toISOString();
  return `postapad-ledger ${ledgerId} ${seq} ${sha256Hex(lines[seq])} ${iso}`;
}
const revision = (noteId, revId, text, extra = {}) => ({ noteId, revId, text, ...extra });

/**
 * Expected report. `lines` are the complete lines of the file; `verified` defaults to all of them.
 */
function report(lines, o = {}) {
  const verified = o.verified ?? lines.length;
  const chainState = o.brokenAt
    ? o.brokenAt.code === "unsupported-version"
      ? "unsupported"
      : "broken"
    : "intact";
  const problems = o.problems ?? [];
  return {
    ok: chainState === "intact" && problems.length === 0,
    ledgerId: o.ledgerId === undefined ? LEDGER : o.ledgerId,
    lines: o.lineCount ?? lines.length,
    verified,
    chain: chainState,
    head: verified > 0 ? headOf(lines, verified - 1) : null,
    brokenAt: o.brokenAt ?? null,
    problems,
    info: o.info ?? [],
  };
}

// The base history: a ledger turned on over two notes with one revision each (backfill), a save,
// and a restore of note A to its first revision.
const BASIC_EVENTS = [
  { kind: "backfill", note: NOTE_A, rev: "1", text: TEXT.a1 },
  { kind: "backfill", note: NOTE_B, rev: "1", text: TEXT.b1 },
  { kind: "save", note: NOTE_A, rev: "2", text: TEXT.a2 },
  { kind: "before-restore", note: NOTE_A, rev: "3", text: TEXT.a3 },
  { kind: "restore", note: NOTE_A, rev: "4", text: TEXT.a1 },
];
const BASIC = chain(BASIC_EVENTS);
const BASIC_REVISIONS = [
  revision(NOTE_A, "1", TEXT.a1),
  revision(NOTE_A, "2", TEXT.a2),
  revision(NOTE_A, "3", TEXT.a3),
  revision(NOTE_A, "4", TEXT.a1),
  revision(NOTE_B, "1", TEXT.b1),
];
const BASIC_NOTES = [
  { noteId: NOTE_A, text: TEXT.a1 },
  { noteId: NOTE_B, text: TEXT.b1 },
];
const without = (revs, noteId, revId) =>
  revs.filter((r) => !(r.noteId === noteId && r.revId === revId));

const PRUNE_EVENTS = [
  ...BASIC_EVENTS,
  { kind: "save", note: NOTE_A, rev: "5", text: TEXT.a5 },
  { kind: "prune", note: NOTE_A, rev: "2", text: TEXT.a2 },
];
const PRUNED = chain(PRUNE_EVENTS);
const PRUNED_REVISIONS = [...without(BASIC_REVISIONS, NOTE_A, "2"), revision(NOTE_A, "5", TEXT.a5)];
const PURGED = chain([...BASIC_EVENTS, { kind: "purge", note: NOTE_B }]);
const REUSED = chain([
  ...BASIC_EVENTS,
  { kind: "purge", note: NOTE_B },
  { kind: "save", note: NOTE_B, rev: "1", text: TEXT.b2 },
]);
// The same history, rewritten from seq 3 on with a different text and consistent hashes.
const FORK = chain(
  BASIC_EVENTS.map((e, i) => (i === 2 ? { ...e, text: "# Groceries\n\n- [x] wine\n" } : e)),
);
const OTHER = chain(BASIC_EVENTS, OTHER_LEDGER);
const TAMPERED_A1 = "# Groceries\n\n- [ ] milk\n- [ ] a line added later\n";

/** Every case: input, file bytes and the hand-written expected report. */
function cases() {
  const list = [];
  const add = (id, purpose, spec, lines, input, expected, tail = "") =>
    list.push({ id, purpose, spec, bytes: bytesOf(lines, tail), input, report: expected });

  // Valid histories.
  add(
    "valid-basic",
    "Backfill, save, before-restore and restore; every revision present, notes match, a receipt in the middle of the chain.",
    "5, 6",
    BASIC,
    { revisions: BASIC_REVISIONS, notes: BASIC_NOTES, anchors: [receipt(BASIC, 3)] },
    report(BASIC),
  );
  const genesisOnly = chain([]);
  add(
    "valid-genesis-only",
    "A new ledger with only its genesis line.",
    "3, 4",
    genesisOnly,
    {},
    report(genesisOnly),
  );
  add(
    "valid-prune",
    "A save that pruned an older revision: its text is gone, the prune line keeps its hash.",
    "4.3, 6.3",
    PRUNED,
    { revisions: PRUNED_REVISIONS, notes: [{ noteId: NOTE_A, text: TEXT.a5 }, BASIC_NOTES[1]] },
    report(PRUNED),
  );
  add(
    "valid-purge",
    "A purged note: one purge line covers all of its revisions.",
    "4.3, 6.3",
    PURGED,
    { revisions: without(BASIC_REVISIONS, NOTE_B, "1"), notes: [BASIC_NOTES[0]] },
    report(PURGED),
  );
  add(
    "valid-revid-reuse-after-purge",
    "After a purge the same note id comes back and its revision ids start again; the newest entry wins.",
    "4.3, 6.3",
    REUSED,
    {
      revisions: [...without(BASIC_REVISIONS, NOTE_B, "1"), revision(NOTE_B, "1", TEXT.b2)],
      notes: [BASIC_NOTES[0], { noteId: NOTE_B, text: TEXT.b2 }],
    },
    report(REUSED),
  );
  add(
    "valid-extra-revision-fields",
    "Revisions carry fields the ledger does not hash (authors, reason, unknown keys); verifiers ignore them.",
    "4.4",
    BASIC,
    {
      revisions: BASIC_REVISIONS.map((r, i) =>
        i === 1
          ? { ...r, authors: ["Mina", "Joon"], reason: "manual" }
          : i === 2
            ? { ...r, "x-later": { any: [1, 2] } }
            : r,
      ),
      notes: BASIC_NOTES,
    },
    report(BASIC),
  );
  const authored = chain(
    BASIC_EVENTS.map((e, i) => (i % 2 === 0 ? { ...e, author: "dk1:Qm9.x_Z-7" } : e)),
  );
  add(
    "valid-author-token",
    "The reserved author column holds a key id token on some lines; readers accept it.",
    "3.2",
    authored,
    { revisions: BASIC_REVISIONS },
    report(authored),
  );
  add(
    "info-unsnapshotted-edits",
    "The note text differs from its newest revision: reported as information, not as tampering.",
    "6.3",
    BASIC,
    {
      revisions: BASIC_REVISIONS,
      notes: [
        { noteId: NOTE_A, text: `${TEXT.a1}- [ ] typed after the last snapshot\n` },
        BASIC_NOTES[1],
      ],
    },
    report(BASIC, { info: [{ code: "unsnapshotted-edits", noteId: NOTE_A }] }),
  );
  add(
    "scope-one-note",
    "Verifying one note: problems of other notes (here a missing revision of note B) are not checked.",
    "6.3",
    BASIC,
    { revisions: without(BASIC_REVISIONS, NOTE_B, "1"), notes: BASIC_NOTES, noteIds: [NOTE_A] },
    report(BASIC),
  );
  add(
    "revision-after-prune",
    "A pruned revision is still present (for example a crash before its file was removed): information only.",
    "6.3",
    PRUNED,
    { revisions: [...PRUNED_REVISIONS, revision(NOTE_A, "2", TEXT.a2)] },
    report(PRUNED, {
      info: [{ code: "revision-present-after-removal", noteId: NOTE_A, revId: "2" }],
    }),
  );

  // Offline rewrites that a later catch-up would otherwise bless (4.5, 6.2).
  const TAMPERED_A2 = "# Groceries\n\n- [x] milk\n- [x] a line added offline\n";
  const rewritten = chain([
    ...BASIC_EVENTS,
    { kind: "backfill", note: NOTE_A, rev: "2", text: TAMPERED_A2 },
  ]);
  add(
    "revision-rewritten",
    "A revision's text was edited while nothing was recording and a later catch-up backfilled the new text over the standing entry: the rewrite is a problem, although the stored text now matches the newest entry.",
    "6.2",
    rewritten,
    {
      revisions: BASIC_REVISIONS.map((r) =>
        r.noteId === NOTE_A && r.revId === "2" ? { ...r, text: TAMPERED_A2 } : r,
      ),
      notes: [{ noteId: NOTE_A, text: TAMPERED_A2 }, BASIC_NOTES[1]],
    },
    report(rewritten, {
      problems: [{ code: "revision-rewritten", noteId: NOTE_A, revId: "2", seq: 6 }],
    }),
  );
  const reusedAfterPrune = chain([
    ...BASIC_EVENTS,
    { kind: "prune", note: NOTE_A, rev: "2", text: TEXT.a2 },
    { kind: "backfill", note: NOTE_A, rev: "2", text: TAMPERED_A2 },
  ]);
  add(
    "valid-revid-reuse-after-prune",
    "A revision id recorded again after its prune is not a rewrite: the earlier entry no longer stands.",
    "6.2",
    reusedAfterPrune,
    {
      revisions: BASIC_REVISIONS.map((r) =>
        r.noteId === NOTE_A && r.revId === "2" ? { ...r, text: TAMPERED_A2 } : r,
      ),
      notes: [{ noteId: NOTE_A, text: TAMPERED_A2 }, BASIC_NOTES[1]],
    },
    report(reusedAfterPrune),
  );
  const LATE = "late";
  const lateRemovals = chain([
    ...BASIC_EVENTS,
    { kind: "save", note: NOTE_A, rev: "5", text: TEXT.a5 },
    { kind: "prune", note: NOTE_A, rev: "2", text: TEXT.a2, author: LATE },
    { kind: "purge", note: NOTE_B, author: LATE },
  ]);
  add(
    "info-disappeared-while-not-recording",
    "A prune and a purge written by a catch-up (author token late): the revision and the note went away while nothing was recording. Information, counted by the app; an ordinary prune or purge carries no token.",
    "4.5, 6.2",
    lateRemovals,
    {
      revisions: [
        ...without(without(BASIC_REVISIONS, NOTE_A, "2"), NOTE_B, "1"),
        revision(NOTE_A, "5", TEXT.a5),
      ],
      notes: [{ noteId: NOTE_A, text: TEXT.a5 }],
    },
    report(lateRemovals, {
      info: [
        { code: "disappeared-while-not-recording", noteId: NOTE_A, seq: 7 },
        { code: "disappeared-while-not-recording", noteId: NOTE_B, seq: 8 },
      ],
    }),
  );

  // Edited lines.
  const editedSha = BASIC.slice();
  editedSha[3] = setField(BASIC[3], 6, sha256Hex(TEXT.a3));
  add(
    "edited-line-content-hash",
    "The content hash of seq 3 was edited; the next line's prev hash no longer matches.",
    "6.1",
    editedSha,
    { revisions: BASIC_REVISIONS },
    report(editedSha, {
      verified: 4,
      brokenAt: { line: 4, code: "prev-hash" },
      info: [{ code: "revisions-not-checked" }],
    }),
  );
  const editedTime = BASIC.slice();
  editedTime[1] = setField(BASIC[1], 2, String(T0 + 30000));
  add(
    "edited-line-time",
    "The time of seq 1 was edited.",
    "6.1",
    editedTime,
    {},
    report(editedTime, { verified: 2, brokenAt: { line: 2, code: "prev-hash" } }),
  );
  const editedLast = BASIC.slice();
  editedLast[5] = setField(BASIC[5], 2, String(atOf(BASIC, 5) + 1));
  add(
    "edited-last-line-anchored",
    "The last line was edited; only the receipt of its original hash shows it.",
    "6.4",
    editedLast,
    { revisions: BASIC_REVISIONS, anchors: [receipt(BASIC, 5)] },
    report(editedLast, { problems: [{ code: "anchor-mismatch", anchor: 0, seq: 5 }] }),
  );
  const limitLast = BASIC.slice();
  limitLast[5] = setField(BASIC[5], 6, sha256Hex(TAMPERED_A1));
  add(
    "limit-edited-last-line",
    "Limit: the last line and its revision were both changed and no receipt exists, so nothing can show it.",
    "1, 6.4",
    limitLast,
    {
      revisions: BASIC_REVISIONS.map((r) =>
        r.noteId === NOTE_A && r.revId === "4" ? { ...r, text: TAMPERED_A1 } : r,
      ),
    },
    report(limitLast),
  );
  const badPrev = BASIC.slice();
  badPrev[2] = setField(BASIC[2], 8, sha256Hex("not the previous line"));
  add(
    "bad-prev-hash",
    "The prev hash of seq 2 was replaced by another well-formed hash.",
    "6.1",
    badPrev,
    {},
    report(badPrev, { verified: 2, brokenAt: { line: 2, code: "prev-hash" } }),
  );
  const badGenesis = BASIC.slice();
  badGenesis[0] = setField(BASIC[0], 8, sha256Hex("anything"));
  add(
    "bad-genesis-prev",
    "The genesis line does not end with 64 zeros.",
    "3.3, 6.1",
    badGenesis,
    {},
    report(badGenesis, { verified: 0, brokenAt: { line: 0, code: "prev-hash" } }),
  );
  const upper = BASIC.slice();
  upper[2] = setField(BASIC[2], 6, fields(BASIC[2])[6].toUpperCase());
  add(
    "bad-hash-uppercase",
    "A content hash in upper case is not canonical.",
    "3.2, 6.1",
    upper,
    {},
    report(upper, { verified: 2, brokenAt: { line: 2, code: "syntax" } }),
  );
  add(
    "bad-content-hash",
    "The text of revision A/2 was changed after it was recorded.",
    "6.3",
    BASIC,
    {
      revisions: BASIC_REVISIONS.map((r) =>
        r.noteId === NOTE_A && r.revId === "2" ? { ...r, text: TEXT.a3 } : r,
      ),
    },
    report(BASIC, { problems: [{ code: "content-mismatch", noteId: NOTE_A, revId: "2", seq: 3 }] }),
  );

  // Removed, reordered and truncated lines.
  const deleted = [...BASIC.slice(0, 2), ...BASIC.slice(3)];
  add(
    "deleted-middle-line",
    "Seq 2 was removed.",
    "6.1",
    deleted,
    {},
    report(deleted, { verified: 2, brokenAt: { line: 2, code: "seq" } }),
  );
  const deletedRenumbered = renumber(deleted);
  add(
    "deleted-line-renumbered",
    "Seq 2 was removed and the later lines renumbered, without rehashing.",
    "6.1",
    deletedRenumbered,
    {},
    report(deletedRenumbered, { verified: 2, brokenAt: { line: 2, code: "prev-hash" } }),
  );
  const swapped = [...BASIC.slice(0, 3), BASIC[4], BASIC[3], BASIC[5]];
  add(
    "reordered-lines",
    "Seq 3 and 4 swapped places.",
    "6.1",
    swapped,
    {},
    report(swapped, { verified: 3, brokenAt: { line: 3, code: "seq" } }),
  );
  const swappedRenumbered = renumber(swapped);
  add(
    "reordered-renumbered",
    "Seq 3 and 4 swapped places and were renumbered, without rehashing.",
    "6.1",
    swappedRenumbered,
    {},
    report(swappedRenumbered, { verified: 3, brokenAt: { line: 3, code: "prev-hash" } }),
  );
  const short = BASIC.slice(0, 4);
  add(
    "truncated-tail-anchored",
    "The last two lines were cut off; a receipt names seq 5.",
    "6.4",
    short,
    { anchors: [receipt(BASIC, 2), receipt(BASIC, 5)] },
    report(short, { problems: [{ code: "anchor-not-reached", anchor: 1, seq: 5 }] }),
  );
  add(
    "truncated-tail-unrecorded-revisions",
    "The last two lines were cut off; the revisions they recorded are still present.",
    "6.3",
    short,
    { revisions: BASIC_REVISIONS },
    report(short, {
      problems: [
        { code: "revision-not-recorded", noteId: NOTE_A, revId: "3" },
        { code: "revision-not-recorded", noteId: NOTE_A, revId: "4" },
      ],
    }),
  );
  add(
    "limit-truncated-tail",
    "Limit: the tail was cut off, with no receipt and no revisions to compare, so nothing can show it.",
    "1, 6.4",
    short,
    {},
    report(short),
  );
  const torn = BASIC.slice(0, 5);
  add(
    "truncated-mid-line",
    "The file ends inside the last line (no final LF).",
    "3.1, 6.1",
    torn,
    {},
    report(torn, { lineCount: 6, brokenAt: { line: 5, code: "incomplete-line" } }),
    BASIC[5].slice(0, 40),
  );

  // Forks and other devices.
  add(
    "forked-rewrite-anchored",
    "The history was rewritten from seq 3 on with consistent hashes; a receipt of the original seq 4 shows it, a receipt of seq 2 still matches.",
    "6.4",
    FORK,
    {
      revisions: BASIC_REVISIONS.map((r) =>
        r.noteId === NOTE_A && r.revId === "2" ? { ...r, text: "# Groceries\n\n- [x] wine\n" } : r,
      ),
      anchors: [receipt(BASIC, 2), receipt(BASIC, 4)],
    },
    report(FORK, { problems: [{ code: "anchor-mismatch", anchor: 1, seq: 4 }] }),
  );
  const dup = [...BASIC.slice(0, 4), FORK[3], ...BASIC.slice(4)];
  add(
    "forked-duplicate-seq",
    "Two different lines with seq 3, both pointing at seq 2.",
    "6.1",
    dup,
    {},
    report(dup, { verified: 4, brokenAt: { line: 4, code: "seq" } }),
  );
  add(
    "wrong-device",
    "The file holds another device's ledger (its genesis names another ledger id).",
    "4.1, 6.1",
    OTHER,
    {},
    report(OTHER, {
      ledgerId: OTHER_LEDGER,
      verified: 0,
      brokenAt: { line: 0, code: "ledger-id" },
    }),
  );
  add(
    "wrong-device-receipt",
    "A receipt of another device's ledger is not evidence for this one.",
    "6.4",
    BASIC,
    { anchors: [receipt(OTHER, 2, OTHER_LEDGER)] },
    report(BASIC, { info: [{ code: "anchor-other-ledger", anchor: 0 }] }),
  );
  add(
    "anchor-unreadable",
    "Receipts that do not follow the receipt format are skipped.",
    "5.1, 6.4",
    BASIC,
    {
      anchors: [
        receipt(BASIC, 3).split(" ").slice(0, 4).join(" "),
        receipt(BASIC, 3).replace("postapad-ledger", "Postapad-Ledger"),
        receipt(BASIC, 1),
      ],
    },
    report(BASIC, {
      info: [
        { code: "anchor-unreadable", anchor: 0 },
        { code: "anchor-unreadable", anchor: 1 },
      ],
    }),
  );
  add(
    "anchor-on-broken-chain",
    "Receipts before the break are checked; one at or after it cannot be reached.",
    "6.4",
    badPrev,
    { anchors: [receipt(BASIC, 1), receipt(BASIC, 4)] },
    report(badPrev, {
      verified: 2,
      brokenAt: { line: 2, code: "prev-hash" },
      problems: [{ code: "anchor-not-reached", anchor: 1, seq: 4 }],
    }),
  );

  // Revisions against entries.
  add(
    "revision-missing",
    "Revision A/3 is gone without a prune or purge line.",
    "6.3",
    BASIC,
    { revisions: without(BASIC_REVISIONS, NOTE_A, "3") },
    report(BASIC, { problems: [{ code: "revision-missing", noteId: NOTE_A, revId: "3", seq: 4 }] }),
  );
  add(
    "revision-not-recorded",
    "Revisions that no entry records (written outside the app).",
    "6.3",
    BASIC,
    {
      revisions: [
        revision(NOTE_C, "1", TEXT.c1),
        ...BASIC_REVISIONS,
        revision(NOTE_A, "9", TEXT.c1),
      ],
    },
    report(BASIC, {
      problems: [
        { code: "revision-not-recorded", noteId: NOTE_A, revId: "9" },
        { code: "revision-not-recorded", noteId: NOTE_C, revId: "1" },
      ],
    }),
  );
  const pruneMismatch = chain([
    ...BASIC_EVENTS,
    { kind: "save", note: NOTE_A, rev: "5", text: TEXT.a5 },
    { kind: "prune", note: NOTE_A, rev: "2", text: TEXT.a3 },
  ]);
  add(
    "prune-mismatch",
    "A prune line names another content hash than the entry that recorded the revision.",
    "6.2",
    pruneMismatch,
    {},
    report(pruneMismatch, {
      problems: [{ code: "prune-mismatch", noteId: NOTE_A, revId: "2", seq: 7 }],
    }),
  );

  // Bytes and syntax.
  list.push({
    id: "crlf",
    purpose: "Line endings converted to CRLF (for example by a git setting).",
    spec: "3.1, 6.1",
    bytes: BASIC.map((l) => `${l}\r\n`).join(""),
    input: {},
    report: report(BASIC, {
      ledgerId: null,
      verified: 0,
      brokenAt: { line: 0, code: "bad-bytes" },
    }),
  });
  const nonAscii = BASIC.slice();
  nonAscii[3] = setField(BASIC[3], 3, "저장");
  add(
    "non-ascii",
    "A field with non-ASCII characters.",
    "3.1, 6.1",
    nonAscii,
    {},
    report(nonAscii, { verified: 3, brokenAt: { line: 3, code: "bad-bytes" } }),
  );
  const v2 = [
    ...BASIC,
    `PL2 6 ${T0 + 360000} save ${NOTE_A} 5 ${sha256Hex(TEXT.a5)} - ${sha256Hex(BASIC[5])} extra`,
  ];
  add(
    "unsupported-version",
    "A line of a later ledger version: verification stops there without calling it tampering.",
    "3.5, 6.1",
    v2,
    {},
    report(v2, { verified: 6, brokenAt: { line: 6, code: "unsupported-version" } }),
  );
  const syntaxCase = (id, purpose, index, mutate) => {
    const lines = BASIC.slice();
    lines[index] = mutate(BASIC[index]);
    add(
      id,
      purpose,
      "3.2, 6.1",
      lines,
      {},
      report(lines, { verified: index, brokenAt: { line: index, code: "syntax" } }),
    );
  };
  syntaxCase("syntax-leading-zero", "A seq with a leading zero is not canonical.", 1, (l) =>
    setField(l, 1, "01"),
  );
  syntaxCase("syntax-number-range", "A time above 2^53 - 1.", 1, (l) =>
    setField(l, 2, "9007199254740992"),
  );
  syntaxCase("syntax-double-space", "Two spaces between fields.", 2, (l) => l.replace(" ", "  "));
  syntaxCase("syntax-trailing-space", "A space at the end of the line.", 2, (l) => `${l} `);
  syntaxCase("syntax-unknown-kind", "An entry kind v1 does not define.", 3, (l) =>
    setField(l, 3, "edit"),
  );
  syntaxCase("syntax-lowercase-note-id", "A note id in lower case.", 3, (l) =>
    setField(l, 4, NOTE_A.toLowerCase()),
  );
  syntaxCase("syntax-extra-field", "Ten fields instead of nine.", 3, (l) => `${l} x`);
  const purgeWithRev = chain([...BASIC_EVENTS, { kind: "purge", note: NOTE_B, rev: "1" }]);
  add(
    "syntax-purge-with-revision",
    "A purge line must leave the revision and hash columns as -.",
    "3.2, 6.1",
    purgeWithRev,
    {},
    report(purgeWithRev, { verified: 6, brokenAt: { line: 6, code: "syntax" } }),
  );
  const blank = [...BASIC, ""];
  add(
    "syntax-blank-line",
    "An empty line after the last entry.",
    "3.1, 6.1",
    blank,
    {},
    report(blank, { verified: 6, brokenAt: { line: 6, code: "syntax" } }),
  );
  const noGenesis = [line(0, T0, "save", NOTE_A, "1", sha256Hex(TEXT.a1), "-", ZERO_HASH)];
  add(
    "genesis-not-first",
    "The first line is not a genesis line.",
    "3.3, 6.1",
    noGenesis,
    {},
    report(noGenesis, { ledgerId: null, verified: 0, brokenAt: { line: 0, code: "genesis" } }),
  );
  const twoGenesis = [
    ...BASIC,
    line(6, T0 + 360000, "genesis", LEDGER, "-", "-", "-", sha256Hex(BASIC[5])),
  ];
  add(
    "genesis-repeated",
    "A second genesis line later in the chain.",
    "3.3, 6.1",
    twoGenesis,
    {},
    report(twoGenesis, { verified: 6, brokenAt: { line: 6, code: "genesis" } }),
  );
  list.push({
    id: "empty-file",
    purpose: "An empty ledger file.",
    spec: "3.1, 6.1",
    bytes: "",
    input: {},
    report: report([], { ledgerId: null, verified: 0, brokenAt: { line: 0, code: "empty" } }),
  });
  return list;
}

// A folder vault synced between three devices, each with its own ledger. Device 1 recorded A/1,
// B/1 and A/2; device 2 back-filled the same revisions, saved B/2 and pruned A/1; device 3 back-filled
// A/2 and B/1 later.
const THIRD_LEDGER = "01JFQ0M3N4P5Q6R7S8T9V0W1XY";
const VAULT_B2 = "Meeting notes, second version.\n";
const backfill = (note, rev, text) => ({ kind: "backfill", note, rev, text });
const D1 = chain([
  backfill(NOTE_A, "1", TEXT.a1),
  backfill(NOTE_B, "1", TEXT.b1),
  { kind: "save", note: NOTE_A, rev: "2", text: TEXT.a2 },
]);
const D2 = chain(
  [
    backfill(NOTE_A, "1", TEXT.a1),
    backfill(NOTE_B, "1", TEXT.b1),
    backfill(NOTE_A, "2", TEXT.a2),
    { kind: "save", note: NOTE_B, rev: "2", text: VAULT_B2 },
    { kind: "prune", note: NOTE_A, rev: "1", text: TEXT.a1 },
  ],
  OTHER_LEDGER,
);
const D3 = chain([backfill(NOTE_A, "2", TEXT.a2), backfill(NOTE_B, "1", TEXT.b1)], THIRD_LEDGER);
const VAULT_REVISIONS = [
  revision(NOTE_A, "2", TEXT.a2),
  revision(NOTE_B, "1", TEXT.b1),
  revision(NOTE_B, "2", VAULT_B2),
];
const VAULT_NOTES = [
  { noteId: NOTE_A, text: TEXT.a2 },
  { noteId: NOTE_B, text: VAULT_B2 },
];

/** Expected vault report; each ledger carries its own hand-written report. */
function vaultReport(ledgers, o = {}) {
  const reports = [...ledgers]
    .sort((a, b) => (a.ledgerId < b.ledgerId ? -1 : 1))
    .map((l) => ({ ledgerId: l.ledgerId, report: l.report }));
  const problems = o.problems ?? [];
  return {
    ok: reports.every((r) => r.report.ok) && problems.length === 0,
    ledgers: reports,
    broken: reports.filter((r) => r.report.chain !== "intact").map((r) => r.ledgerId),
    problems,
    info: o.info ?? [],
  };
}

/** Vault cases: several ledgers of one vault verified together (LEDGER.md 6.6). */
function vaultCases() {
  const list = [];
  const add = (id, purpose, ledgers, input, o) =>
    list.push({ id, purpose, spec: "6.6", ledgers, input, report: vaultReport(ledgers, o) });
  const l1 = { ledgerId: LEDGER, lines: D1, report: report(D1) };
  const l2 = { ledgerId: OTHER_LEDGER, lines: D2, report: report(D2, { ledgerId: OTHER_LEDGER }) };
  const l3 = { ledgerId: THIRD_LEDGER, lines: D3, report: report(D3, { ledgerId: THIRD_LEDGER }) };

  add(
    "vault-two-devices",
    "Two intact ledgers: a revision pruned by one device and recorded by the other is accounted for, and a note matching either device's newest revision is not edited.",
    [l2, l1],
    { revisions: VAULT_REVISIONS, notes: VAULT_NOTES },
    {},
  );
  add(
    "vault-unrecorded-and-missing",
    "A revision no ledger records, and a revision recorded by one device that is gone without a prune.",
    [l1, l2],
    { revisions: [...without(VAULT_REVISIONS, NOTE_B, "2"), revision(NOTE_C, "1", TEXT.c1)] },
    {
      problems: [
        { code: "revision-missing", noteId: NOTE_B, revId: "2", ledgerId: OTHER_LEDGER, seq: 4 },
        { code: "revision-not-recorded", noteId: NOTE_C, revId: "1" },
      ],
    },
  );
  const d2Broken = D2.slice();
  d2Broken[2] = setField(D2[2], 2, String(atOf(D2, 2) + 1));
  add(
    "vault-one-ledger-broken",
    "Three ledgers, one broken: its lines do not count, so its prune and its save of B/2 are not seen.",
    [
      l1,
      {
        ledgerId: OTHER_LEDGER,
        lines: d2Broken,
        report: report(d2Broken, {
          ledgerId: OTHER_LEDGER,
          verified: 3,
          brokenAt: { line: 3, code: "prev-hash" },
        }),
      },
      l3,
    ],
    { revisions: VAULT_REVISIONS, notes: VAULT_NOTES },
    {
      problems: [
        { code: "revision-missing", noteId: NOTE_A, revId: "1", ledgerId: LEDGER, seq: 1 },
        { code: "revision-not-recorded", noteId: NOTE_B, revId: "2" },
      ],
      info: [{ code: "unsnapshotted-edits", noteId: NOTE_B }],
    },
  );
  add(
    "vault-mismatch-and-anchors",
    "A changed revision, an edited note, and receipts routed to their ledgers: one matches, one is not reached, one names a ledger the vault does not have (a problem), one is unreadable.",
    [
      {
        ...l1,
        report: report(D1, { problems: [{ code: "anchor-not-reached", anchor: 1, seq: 9 }] }),
      },
      l2,
    ],
    {
      revisions: VAULT_REVISIONS.map((r) =>
        r.noteId === NOTE_B && r.revId === "1" ? { ...r, text: "Changed later.\n" } : r,
      ),
      notes: [{ noteId: NOTE_A, text: `${TEXT.a2}- [ ] typed later\n` }, VAULT_NOTES[1]],
      anchors: [
        receipt(D2, 3, OTHER_LEDGER),
        `postapad-ledger ${LEDGER} 9 ${sha256Hex("not reached")} 2026-01-01T00:09:00.000Z`,
        receipt(D3, 1, THIRD_LEDGER),
        "not a receipt",
      ],
    },
    {
      problems: [
        { code: "content-mismatch", noteId: NOTE_B, revId: "1", ledgerId: LEDGER, seq: 2 },
        { code: "anchor-ledger-missing", anchor: 2 },
      ],
      info: [
        { code: "unsnapshotted-edits", noteId: NOTE_A },
        { code: "anchor-unreadable", anchor: 3 },
      ],
    },
  );
  const d1Broken = D1.slice();
  d1Broken[2] = setField(D1[2], 8, sha256Hex("not the previous line"));
  add(
    "vault-no-intact-ledger",
    "The only ledger is broken: revisions are not checked at all.",
    [
      {
        ledgerId: LEDGER,
        lines: d1Broken,
        report: report(d1Broken, { verified: 2, brokenAt: { line: 2, code: "prev-hash" } }),
      },
    ],
    { revisions: VAULT_REVISIONS },
    { info: [{ code: "revisions-not-checked" }] },
  );
  add(
    "vault-ledger-deleted-receipt",
    "A device's ledger file was deleted, but a receipt of it exists: the receipt names a ledger the vault does not have, which is a problem (not an info item).",
    [l1],
    { anchors: [receipt(D2, 3, OTHER_LEDGER)] },
    { problems: [{ code: "anchor-ledger-missing", anchor: 0 }] },
  );
  add(
    "vault-no-ledger-receipt",
    "Every ledger file was deleted and a receipt of one is left: nothing to verify against, and the receipt is a problem.",
    [],
    { anchors: [receipt(D1, 2, LEDGER)] },
    { problems: [{ code: "anchor-ledger-missing", anchor: 0 }] },
  );
  add(
    "vault-head-unreadable",
    "Head files that exist but cannot be read (or are not <seq> <entryHash>) are problems, listed by ledger id.",
    [l1],
    { unreadableHeads: ["not-a-ledger-id", LEDGER] },
    {
      problems: [
        { code: "head-unreadable", ledgerId: LEDGER },
        { code: "head-unreadable", ledgerId: "not-a-ledger-id" },
      ],
    },
  );
  // Turned on over notes A and B, off for a while (A/1 and A/2 pruned, A/5 saved, note B purged), then on
  // again: the catch-up appends, per note in id order, the prunes of A's vanished revisions in seq order and
  // the backfill of A/5, then a purge of B (no revision left). `catchUp` lets an implementation re-plan it.
  const catchUpAt = T0 + 10 * 60000;
  const caughtUp = chain([
    backfill(NOTE_A, "1", TEXT.a1),
    backfill(NOTE_A, "2", TEXT.a2),
    backfill(NOTE_A, "3", TEXT.a3),
    backfill(NOTE_B, "1", TEXT.b1),
    { kind: "prune", note: NOTE_A, rev: "1", text: TEXT.a1, at: catchUpAt, author: "late" },
    { kind: "prune", note: NOTE_A, rev: "2", text: TEXT.a2, at: catchUpAt, author: "late" },
    { kind: "backfill", note: NOTE_A, rev: "5", text: TEXT.a5, at: catchUpAt },
    { kind: "purge", note: NOTE_B, at: catchUpAt, author: "late" },
  ]);
  add(
    "vault-catch-up",
    "A ledger turned on again after a pause: per note in id order, a prune per vanished revision (seq order), then the backfill of the new one; a purge for the note with no revision left. Its prune and purge lines carry the author token late and are reported as information. Re-planning the catch-up over the first five lines gives exactly the rest.",
    [
      {
        ledgerId: LEDGER,
        lines: caughtUp,
        report: report(caughtUp, {
          info: [
            { code: "disappeared-while-not-recording", noteId: NOTE_A, seq: 5 },
            { code: "disappeared-while-not-recording", noteId: NOTE_A, seq: 6 },
            { code: "disappeared-while-not-recording", noteId: NOTE_B, seq: 8 },
          ],
        }),
      },
    ],
    {
      revisions: [
        revision(NOTE_A, "5", TEXT.a5, { at: T0 + 9 * 60000 }),
        revision(NOTE_A, "3", TEXT.a3, { at: T0 + 2 * 60000 }),
      ],
      notes: [{ noteId: NOTE_A, text: TEXT.a5 }],
      catchUp: { ledgerId: LEDGER, from: 5, atMs: catchUpAt },
    },
    {},
  );
  list.at(-1).spec = "4.5, 6.6";
  return list;
}

/** Splits file bytes into LF-terminated lines (a final segment without LF counts as a line). */
function lineHashes(buf) {
  if (buf.length === 0) return [];
  const parts = [];
  let start = 0;
  for (let i = 0; i < buf.length; i++)
    if (buf[i] === 0x0a) {
      parts.push(buf.subarray(start, i));
      start = i + 1;
    }
  if (start < buf.length) parts.push(buf.subarray(start));
  return parts.map((p) => sha256Hex(p));
}

/** All vector files as `relative path → bytes`, in a fixed order. */
export function buildVectors() {
  const files = new Map();
  const all = cases();
  for (const c of all) {
    const bytes = Buffer.from(c.bytes, "utf8");
    const json = {
      id: c.id,
      purpose: c.purpose,
      spec: c.spec,
      ledger: `${c.id}.ledger`,
      ledgerId: LEDGER,
      ...c.input,
      lineHashes: lineHashes(bytes),
      report: c.report,
    };
    files.set(`cases/${c.id}.ledger`, bytes);
    files.set(`cases/${c.id}.json`, Buffer.from(`${JSON.stringify(json, null, 2)}\n`, "utf8"));
  }
  const vault = vaultCases();
  for (const v of vault) {
    const ledgers = v.ledgers.map((l) => {
      const bytes = Buffer.from(bytesOf(l.lines), "utf8");
      files.set(`vault/${v.id}/${l.ledgerId}.ledger`, bytes);
      return {
        ledgerId: l.ledgerId,
        ledger: `${l.ledgerId}.ledger`,
        lineHashes: lineHashes(bytes),
      };
    });
    const json = {
      id: v.id,
      purpose: v.purpose,
      spec: v.spec,
      ledgers,
      ...v.input,
      report: v.report,
    };
    files.set(`vault/${v.id}/case.json`, Buffer.from(`${JSON.stringify(json, null, 2)}\n`, "utf8"));
  }
  const manifest = {
    format: "postapad-ledger-vectors",
    version: 1,
    cases: all.map((c) => c.id),
    vaultCases: vault.map((v) => v.id),
  };
  files.set("manifest.json", Buffer.from(`${JSON.stringify(manifest, null, 2)}\n`, "utf8"));
  return files;
}

/** Paths that differ between the generator and `dir` (missing, changed or extra files). */
export function diffVectors(dir) {
  const want = buildVectors();
  const diffs = [];
  for (const [path, bytes] of want) {
    let have;
    try {
      have = readFileSync(join(dir, path));
    } catch {
      diffs.push(`missing ${path}`);
      continue;
    }
    if (!have.equals(bytes)) diffs.push(`changed ${path}`);
  }
  const walk = (rel) =>
    readdirSync(join(dir, rel), { withFileTypes: true }).flatMap((d) =>
      d.isDirectory() ? walk(`${rel}${d.name}/`) : [`${rel}${d.name}`],
    );
  for (const path of walk("")) if (!want.has(path)) diffs.push(`extra ${path}`);
  return diffs;
}

const here = dirname(fileURLToPath(import.meta.url));
export const VECTORS_DIR = resolve(here, "..", "fixtures", "ledger");

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  if (process.argv.includes("--check")) {
    const diffs = diffVectors(VECTORS_DIR);
    for (const d of diffs) console.error(d);
    process.exit(diffs.length === 0 ? 0 : 1);
  }
  for (const sub of ["cases", "vault"])
    rmSync(join(VECTORS_DIR, sub), { recursive: true, force: true });
  for (const [path, bytes] of buildVectors()) {
    mkdirSync(dirname(join(VECTORS_DIR, path)), { recursive: true });
    writeFileSync(join(VECTORS_DIR, path), bytes);
  }
  console.log(`wrote ${buildVectors().size} files to ${VECTORS_DIR}`);
}
