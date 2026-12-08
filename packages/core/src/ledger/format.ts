// History ledger lines (docs/LEDGER.md section 3): parse, write, entry and content hashes, receipts.
// Pure TypeScript: no DOM, Node or Electron APIs.

import { sha256Hex } from "./sha256";

/** Entry hash of no line: the `prevHash` of line 0. */
export const ZERO_HASH = "0".repeat(64);

export type LedgerKind =
  "genesis" | "save" | "before-restore" | "restore" | "backfill" | "prune" | "purge";
/** Kinds that record one revision and the hash of its text. */
export type LedgerContentKind = "save" | "before-restore" | "restore" | "backfill";

const CONTENT_KINDS: ReadonlySet<string> = new Set([
  "save",
  "before-restore",
  "restore",
  "backfill",
]);
const KINDS: ReadonlySet<string> = new Set([...CONTENT_KINDS, "genesis", "prune", "purge"]);

export const isContentKind = (kind: string): kind is LedgerContentKind => CONTENT_KINDS.has(kind);

const ULID = /^[0-7][0-9A-HJKMNP-TV-Z]{25}$/;
const NUM = /^(0|[1-9][0-9]{0,15})$/;
const REV = /^[A-Za-z0-9._-]{1,64}$/;
const HEX = /^[0-9a-f]{64}$/;
const AUTHOR = /^[A-Za-z0-9._:-]{1,128}$/;
const OTHER_VERSION = /^PL[1-9][0-9]*$/;
const RECEIPT =
  /^postapad-ledger ([0-7][0-9A-HJKMNP-TV-Z]{25}) (0|[1-9][0-9]{0,15}) ([0-9a-f]{64}) [0-9]{4}-[0-9]{2}-[0-9]{2}T[0-9]{2}:[0-9]{2}:[0-9]{2}(\.[0-9]{3})?Z$/;

/** The author token of a `prune` or `purge` line that a catch-up wrote after the history was not recording. */
export const LATE_AUTHOR = "late";

const isNum = (s: string): boolean => NUM.test(s) && Number(s) <= Number.MAX_SAFE_INTEGER;

/** `(seq, entryHash)` of a ledger's last line. */
export interface LedgerHead {
  readonly seq: number;
  readonly entryHash: string;
}

/** One parsed line. `revId` and `contentSha256` are `null` for `genesis` and `purge`; `author` `null` for `-`. */
export interface LedgerEntry {
  readonly seq: number;
  readonly atMs: number;
  readonly kind: LedgerKind;
  /** The note; the ledger id in a `genesis` line. */
  readonly noteId: string;
  readonly revId: string | null;
  readonly contentSha256: string | null;
  readonly author: string | null;
  readonly prevHash: string;
}

/**
 * Parses one line (printable ASCII, without its LF). Returns the entry, or the break code of section 6.1 when the
 * line is not a well-formed version 1 line (`seq`, genesis position and hashes are checked by the verifier).
 */
export function parseLedgerLine(line: string): LedgerEntry | "syntax" | "unsupported-version" {
  const f = line.split(" ");
  const version = f[0] ?? "";
  if (OTHER_VERSION.test(version) && version !== "PL1") return "unsupported-version";
  if (f.length !== 9 || version !== "PL1") return "syntax";
  const [, seq = "", at = "", kind = "", note = "", rev = "", hash = "", author = "", prev = ""] =
    f;
  if (!isNum(seq) || !isNum(at) || !KINDS.has(kind) || !ULID.test(note)) return "syntax";
  if (!AUTHOR.test(author) || !HEX.test(prev)) return "syntax";
  const absent = rev === "-" && hash === "-";
  const present = rev !== "-" && REV.test(rev) && HEX.test(hash);
  if (kind === "genesis" || kind === "purge" ? !absent : !present) return "syntax";
  return {
    seq: Number(seq),
    atMs: Number(at),
    kind: kind as LedgerKind,
    noteId: note,
    revId: absent ? null : rev,
    contentSha256: absent ? null : hash,
    author: author === "-" ? null : author,
    prevHash: prev,
  };
}

/** Writes an entry as its one valid line (without LF). Throws on a value outside section 3.2. */
export function formatLedgerLine(e: LedgerEntry): string {
  const bad = (what: string): never => {
    throw new Error(`Not a valid ledger ${what}.`);
  };
  if (!Number.isSafeInteger(e.seq) || e.seq < 0) bad("seq");
  if (!Number.isSafeInteger(e.atMs) || e.atMs < 0) bad("time");
  if (!KINDS.has(e.kind)) bad("kind");
  if (!ULID.test(e.noteId)) bad("note id");
  const bare = e.kind === "genesis" || e.kind === "purge";
  if (bare && (e.revId !== null || e.contentSha256 !== null)) bad("entry");
  if (!bare && (e.revId === null || e.revId === "-" || !REV.test(e.revId))) bad("revision id");
  if (!bare && (e.contentSha256 === null || !HEX.test(e.contentSha256))) bad("content hash");
  if (e.author !== null && !AUTHOR.test(e.author)) bad("author");
  if (!HEX.test(e.prevHash)) bad("previous hash");
  return [
    "PL1",
    String(e.seq),
    String(e.atMs),
    e.kind,
    e.noteId,
    e.revId ?? "-",
    e.contentSha256 ?? "-",
    e.author ?? "-",
    e.prevHash,
  ].join(" ");
}

/** Entry hash of a line (its ASCII bytes without the LF). */
export function entryHash(line: string): string {
  return sha256Hex(line);
}

/** SHA-256 of a revision's text as stored (its UTF-8 bytes, nothing normalised). */
export function contentHash(text: string): string {
  return sha256Hex(text);
}

/** A revision event to record (section 4.3). Content hashes are computed by the caller (`contentHash`). */
export type LedgerEvent =
  | {
      readonly kind: LedgerContentKind | "prune";
      readonly noteId: string;
      readonly revId: string;
      readonly contentSha256: string;
      /** A `prune` found by a catch-up: written with the author token `late` (section 4.5). */
      readonly late?: true;
    }
  | { readonly kind: "purge"; readonly noteId: string; readonly late?: true };

/** A writer's clock reading as a valid `atMs`. */
const atOf = (now: number): number =>
  Number.isFinite(now) ? Math.min(Math.max(0, Math.floor(now)), Number.MAX_SAFE_INTEGER) : 0;

/** Line 0 of a new ledger. */
export function genesisLine(ledgerId: string, now: number): string {
  return formatLedgerLine({
    seq: 0,
    atMs: atOf(now),
    kind: "genesis",
    noteId: ledgerId,
    revId: null,
    contentSha256: null,
    author: null,
    prevHash: ZERO_HASH,
  });
}

/** The lines that record `events` after `head`, in order, and the new head. Writers of this version write no author, except `late` on a catch-up's prune and purge lines. */
export function appendLedgerLines(
  head: LedgerHead,
  events: readonly LedgerEvent[],
  now: number,
): { readonly lines: string[]; readonly head: LedgerHead } {
  const atMs = atOf(now);
  const lines: string[] = [];
  let tip = head;
  for (const ev of events) {
    const line = formatLedgerLine({
      seq: tip.seq + 1,
      atMs,
      kind: ev.kind,
      noteId: ev.noteId,
      revId: ev.kind === "purge" ? null : ev.revId,
      contentSha256: ev.kind === "purge" ? null : ev.contentSha256,
      author: ev.late === true ? LATE_AUTHOR : null,
      prevHash: tip.entryHash,
    });
    lines.push(line);
    tip = { seq: tip.seq + 1, entryHash: entryHash(line) };
  }
  return { lines, head: tip };
}

/** A receipt (section 5.1): `postapad-ledger <ledgerId> <seq> <entryHash> <time>`, `time` from the head's `atMs`. */
export function receiptLine(ledgerId: string, head: LedgerHead, atMs: number): string {
  return `postapad-ledger ${ledgerId} ${String(head.seq)} ${head.entryHash} ${new Date(atOf(atMs)).toISOString()}`;
}

/** A readable receipt's `(ledgerId, seq, entryHash)`, or `null` when it does not match section 5.1 exactly. */
export function parseReceipt(
  receipt: string,
): { readonly ledgerId: string; readonly seq: number; readonly entryHash: string } | null {
  const m = RECEIPT.exec(receipt);
  if (!m) return null;
  return { ledgerId: m[1]!, seq: Number(m[2]), entryHash: m[3]! };
}
