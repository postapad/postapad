// Offline verification of history ledgers (docs/LEDGER.md section 6): one ledger (`verifyLedger`) and every
// ledger of a vault together (`verifyVault`). Reports hold stable codes only, never UI text.
// Pure TypeScript: no DOM, Node or Electron APIs.

import {
  LATE_AUTHOR,
  ZERO_HASH,
  isContentKind,
  parseLedgerLine,
  parseReceipt,
  type LedgerHead,
} from "./format";
import { utf8Bytes } from "../content/sha256";
import { sha256Hex } from "./sha256";

/** A revision present in the vault. Other fields (time, reason, authors, ...) are ignored (section 4.4). */
export interface LedgerRevisionInput {
  readonly noteId: string;
  readonly revId: string;
  readonly text: string;
}

/** A note's current text. */
export interface LedgerNoteInput {
  readonly noteId: string;
  readonly text: string;
}

export interface VerifyLedgerInput {
  /** The ledger id the caller expects (file name or the device's own record). */
  readonly ledgerId: string;
  readonly revisions?: readonly LedgerRevisionInput[];
  readonly notes?: readonly LedgerNoteInput[];
  /** Receipt lines (section 5.1), head files in the same form. */
  readonly anchors?: readonly string[];
  /** Limits the revision and note checks to these notes. */
  readonly noteIds?: readonly string[];
  /**
   * `verifyVault` only: ids of the ledgers whose head file (section 5.2) exists but could not be read or is not
   * `<seq> <entryHash>` and LF. Each is a problem (`head-unreadable`).
   */
  readonly unreadableHeads?: readonly string[];
}

export type LedgerBreakCode =
  | "empty"
  | "incomplete-line"
  | "bad-bytes"
  | "unsupported-version"
  | "syntax"
  | "seq"
  | "genesis"
  | "prev-hash"
  | "ledger-id";

export type LedgerProblem =
  | {
      readonly code:
        "content-mismatch" | "revision-missing" | "prune-mismatch" | "revision-rewritten";
      readonly noteId: string;
      readonly revId: string;
      readonly seq: number;
    }
  | { readonly code: "revision-not-recorded"; readonly noteId: string; readonly revId: string }
  | {
      readonly code: "anchor-not-reached" | "anchor-mismatch";
      readonly anchor: number;
      readonly seq: number;
    };

export type LedgerInfo =
  | { readonly code: "revisions-not-checked" }
  | {
      readonly code: "revision-present-after-removal";
      readonly noteId: string;
      readonly revId: string;
    }
  | { readonly code: "unsnapshotted-edits"; readonly noteId: string }
  | {
      /** A `prune` or `purge` a catch-up wrote: the revision or note went away while nothing was recording. */
      readonly code: "disappeared-while-not-recording";
      readonly noteId: string;
      readonly seq: number;
    }
  | { readonly code: "anchor-unreadable" | "anchor-other-ledger"; readonly anchor: number };

/** Section 6.5. */
export interface LedgerReport {
  readonly ok: boolean;
  readonly ledgerId: string | null;
  readonly lines: number;
  readonly verified: number;
  readonly chain: "intact" | "broken" | "unsupported";
  readonly head: LedgerHead | null;
  readonly brokenAt: { readonly line: number; readonly code: LedgerBreakCode } | null;
  readonly problems: LedgerProblem[];
  readonly info: LedgerInfo[];
}

export type VaultLedgerProblem =
  | {
      readonly code: "content-mismatch" | "revision-missing";
      readonly noteId: string;
      readonly revId: string;
      readonly ledgerId: string;
      readonly seq: number;
    }
  | { readonly code: "revision-not-recorded"; readonly noteId: string; readonly revId: string }
  | { readonly code: "anchor-ledger-missing"; readonly anchor: number }
  | { readonly code: "head-unreadable"; readonly ledgerId: string };

/** Section 6.6. */
export interface VaultLedgerReport {
  readonly ok: boolean;
  readonly ledgers: { readonly ledgerId: string; readonly report: LedgerReport }[];
  readonly broken: string[];
  readonly problems: VaultLedgerProblem[];
  readonly info: LedgerInfo[];
}

type RevisionProblem = Extract<LedgerProblem, { readonly noteId: string }>;

/** A line of the verified prefix. */
interface Entry {
  readonly seq: number;
  readonly kind: string;
  readonly note: string;
  readonly rev: string;
  readonly sha: string;
  readonly hash: string;
  readonly late: boolean;
}

/** Per `(noteId, revId)`: the newest content entry (`sha` null for a prune with none) and whether it was removed. */
interface RevState {
  readonly noteId: string;
  readonly revId: string;
  sha: string | null;
  seq: number;
  removed: boolean;
}

const byteCmp = (a: string, b: string): number => (a < b ? -1 : a > b ? 1 : 0);
const revOrder = (
  a: { readonly noteId: string; readonly revId: string },
  b: { readonly noteId: string; readonly revId: string },
): number => byteCmp(a.noteId, b.noteId) || byteCmp(a.revId, b.revId);
const keyOf = (noteId: string, revId: string): string => `${noteId} ${revId}`;

/** Hashes each text once per verification. */
class TextHashes {
  private readonly cache = new Map<string, string>();
  of(text: string): string {
    let h = this.cache.get(text);
    if (h === undefined) {
      h = sha256Hex(text);
      this.cache.set(text, h);
    }
    return h;
  }
}

/** Per-revision state of one ledger's entries (sections 6.3 and 6.6). */
function revisionStates(entries: readonly Entry[]): Map<string, RevState> {
  const state = new Map<string, RevState>();
  for (const e of entries) {
    const key = keyOf(e.note, e.rev);
    if (isContentKind(e.kind))
      state.set(key, { noteId: e.note, revId: e.rev, sha: e.sha, seq: e.seq, removed: false });
    else if (e.kind === "prune") {
      const s = state.get(key);
      if (s) s.removed = true;
      else state.set(key, { noteId: e.note, revId: e.rev, sha: null, seq: e.seq, removed: true });
    } else if (e.kind === "purge") {
      for (const s of state.values()) if (s.noteId === e.note) s.removed = true;
    }
  }
  return state;
}

/** Per note: the hash of its newest content entry still standing (section 6.3, `unsnapshotted-edits`). */
function standingNoteHashes(entries: readonly Entry[]): Map<string, string> {
  const last = new Map<string, { rev: string; sha: string }>();
  for (const e of entries) {
    if (isContentKind(e.kind)) last.set(e.note, { rev: e.rev, sha: e.sha });
    else if (e.kind === "purge" || (e.kind === "prune" && last.get(e.note)?.rev === e.rev))
      last.delete(e.note);
  }
  return new Map([...last].map(([note, l]) => [note, l.sha]));
}

const scopeOf =
  (noteIds: readonly string[] | undefined) =>
  (noteId: string): boolean =>
    noteIds?.includes(noteId) ?? true;

/** Chain, entry and anchor checks; the verified prefix is returned for the revision checks. */
function verifyChain(
  data: Uint8Array,
  ledgerId: string,
  anchors: readonly string[],
): {
  report: Omit<LedgerReport, "ok" | "problems" | "info">;
  entries: Entry[];
  problems: LedgerProblem[];
  entryInfo: LedgerInfo[];
  anchorProblems: LedgerProblem[];
  anchorInfo: LedgerInfo[];
} {
  const parts: Uint8Array[] = [];
  let start = 0;
  for (let i = 0; i < data.length; i++)
    if (data[i] === 0x0a) {
      parts.push(data.subarray(start, i));
      start = i + 1;
    }
  const incompleteTail = start < data.length;
  if (incompleteTail) parts.push(data.subarray(start));

  const entries: Entry[] = [];
  let foundId: string | null = null;
  let brokenAt: { line: number; code: LedgerBreakCode } | null =
    data.length === 0 ? { line: 0, code: "empty" } : null;
  for (let i = 0; i < parts.length && brokenAt === null; i++) {
    const part = parts[i]!;
    if (incompleteTail && i === parts.length - 1) {
      brokenAt = { line: i, code: "incomplete-line" };
      break;
    }
    if (part.some((b) => b < 0x20 || b > 0x7e)) {
      brokenAt = { line: i, code: "bad-bytes" };
      break;
    }
    const e = parseLedgerLine(asciiOf(part));
    if (typeof e === "string") {
      brokenAt = { line: i, code: e };
      break;
    }
    if (i === 0 && e.kind === "genesis") foundId = e.noteId;
    const prev = i === 0 ? ZERO_HASH : entries[i - 1]!.hash;
    let code: LedgerBreakCode | null = null;
    if (e.seq !== i) code = "seq";
    else if ((e.kind === "genesis") !== (i === 0)) code = "genesis";
    else if (e.prevHash !== prev) code = "prev-hash";
    else if (i === 0 && e.noteId !== ledgerId) code = "ledger-id";
    if (code !== null) {
      brokenAt = { line: i, code };
      break;
    }
    entries.push({
      seq: i,
      kind: e.kind,
      note: e.noteId,
      rev: e.revId ?? "-",
      sha: e.contentSha256 ?? "-",
      hash: sha256Hex(part),
      late: e.author === LATE_AUTHOR && (e.kind === "prune" || e.kind === "purge"),
    });
  }

  // Entry checks (6.2): a prune must name the hash of the newest content entry since the note's last purge, and a
  // content entry must not replace a standing entry of the same revision with a different hash.
  const problems: LedgerProblem[] = [];
  const entryInfo: LedgerInfo[] = [];
  const recorded = new Map<string, string>();
  const standing = new Map<string, string>();
  for (const e of entries) {
    const key = keyOf(e.note, e.rev);
    if (isContentKind(e.kind)) {
      const was = standing.get(key);
      if (was !== undefined && was !== e.sha)
        problems.push({ code: "revision-rewritten", noteId: e.note, revId: e.rev, seq: e.seq });
      recorded.set(key, e.sha);
      standing.set(key, e.sha);
    } else if (e.kind === "purge") {
      for (const k of [...recorded.keys()]) if (k.startsWith(`${e.note} `)) recorded.delete(k);
      for (const k of [...standing.keys()]) if (k.startsWith(`${e.note} `)) standing.delete(k);
    } else if (e.kind === "prune") {
      const known = recorded.get(key);
      if (known !== undefined && known !== e.sha)
        problems.push({ code: "prune-mismatch", noteId: e.note, revId: e.rev, seq: e.seq });
      standing.delete(key);
    }
    if (e.late)
      entryInfo.push({ code: "disappeared-while-not-recording", noteId: e.note, seq: e.seq });
  }

  // Anchor checks (6.4).
  const anchorProblems: LedgerProblem[] = [];
  const anchorInfo: LedgerInfo[] = [];
  anchors.forEach((a, anchor) => {
    const r = parseReceipt(a);
    if (!r) anchorInfo.push({ code: "anchor-unreadable", anchor });
    else if (r.ledgerId !== ledgerId) anchorInfo.push({ code: "anchor-other-ledger", anchor });
    else if (r.seq >= entries.length)
      anchorProblems.push({ code: "anchor-not-reached", anchor, seq: r.seq });
    else if (entries[r.seq]!.hash !== r.entryHash)
      anchorProblems.push({ code: "anchor-mismatch", anchor, seq: r.seq });
  });

  const tip = entries.at(-1);
  return {
    report: {
      ledgerId: foundId,
      lines: parts.length,
      verified: entries.length,
      chain:
        brokenAt === null
          ? "intact"
          : brokenAt.code === "unsupported-version"
            ? "unsupported"
            : "broken",
      head: tip ? { seq: tip.seq, entryHash: tip.hash } : null,
      brokenAt,
    },
    entries,
    problems,
    entryInfo,
    anchorProblems,
    anchorInfo,
  };
}

/** A line of printable ASCII bytes as a string (in chunks: a line may be long). */
function asciiOf(bytes: Uint8Array): string {
  let out = "";
  for (let i = 0; i < bytes.length; i += 8192)
    out += String.fromCharCode(...bytes.subarray(i, i + 8192));
  return out;
}

const bytesOf = (data: Uint8Array | string): Uint8Array =>
  typeof data === "string" ? utf8Bytes(data) : data;

/** Verifies one ledger (sections 6.1 to 6.5). `data` is the file's bytes (a string is taken as its UTF-8 bytes). */
export function verifyLedger(data: Uint8Array | string, input: VerifyLedgerInput): LedgerReport {
  const chain = verifyChain(bytesOf(data), input.ledgerId, input.anchors ?? []);
  const { entries } = chain;
  const intact = chain.report.chain === "intact";
  const problems: LedgerProblem[] = [...chain.problems];
  const info: LedgerInfo[] = [];
  const inScope = scopeOf(input.noteIds);
  const hashes = new TextHashes();

  if (!intact && (input.revisions || input.notes)) info.push({ code: "revisions-not-checked" });
  info.push(...chain.entryInfo);
  if (intact && input.revisions) {
    const state = revisionStates(entries);
    const found: RevisionProblem[] = [];
    const after: { code: "revision-present-after-removal"; noteId: string; revId: string }[] = [];
    const present = new Set<string>();
    for (const r of input.revisions) {
      if (!inScope(r.noteId)) continue;
      const key = keyOf(r.noteId, r.revId);
      present.add(key);
      const s = state.get(key);
      const sha = s?.sha ?? null;
      if (!s || sha === null)
        found.push({ code: "revision-not-recorded", noteId: r.noteId, revId: r.revId });
      else if (hashes.of(r.text) !== sha)
        found.push({ code: "content-mismatch", noteId: r.noteId, revId: r.revId, seq: s.seq });
      else if (s.removed)
        after.push({ code: "revision-present-after-removal", noteId: r.noteId, revId: r.revId });
    }
    for (const [key, s] of state)
      if (inScope(s.noteId) && s.sha !== null && !s.removed && !present.has(key))
        found.push({ code: "revision-missing", noteId: s.noteId, revId: s.revId, seq: s.seq });
    problems.push(...found.sort(revOrder));
    info.push(...after.sort(revOrder));
  }
  if (intact && input.notes) {
    const standing = standingNoteHashes(entries);
    const edited = input.notes
      .filter((n) => inScope(n.noteId))
      .filter((n) => {
        const sha = standing.get(n.noteId);
        return sha !== undefined && sha !== hashes.of(n.text);
      })
      .map((n) => n.noteId)
      .sort(byteCmp);
    for (const noteId of edited) info.push({ code: "unsnapshotted-edits", noteId });
  }
  problems.push(...chain.anchorProblems);
  info.push(...chain.anchorInfo);
  return { ok: intact && problems.length === 0, ...chain.report, problems, info };
}

/** One ledger file of a vault (`.postapad/ledger/<ledgerId>.ledger`). */
export interface VaultLedgerInput {
  readonly ledgerId: string;
  readonly bytes: Uint8Array | string;
}

/** Verifies every ledger of a vault and checks revisions and notes against the intact ones together (6.6). */
export function verifyVault(
  ledgers: readonly VaultLedgerInput[],
  input: Omit<VerifyLedgerInput, "ledgerId">,
): VaultLedgerReport {
  const anchors = input.anchors ?? [];
  const receipts = anchors.map((a) => parseReceipt(a));
  const known = new Set(ledgers.map((l) => l.ledgerId));
  const intact: { ledgerId: string; entries: Entry[] }[] = [];
  const reports = [...ledgers]
    .sort((a, b) => byteCmp(a.ledgerId, b.ledgerId))
    .map((l) => {
      const mine = receipts.flatMap((r, i) => (r?.ledgerId === l.ledgerId ? [i] : []));
      const chain = verifyChain(
        bytesOf(l.bytes),
        l.ledgerId,
        mine.map((i) => anchors[i]!),
      );
      const anchorProblems = chain.anchorProblems.map((p) =>
        "anchor" in p ? { ...p, anchor: mine[p.anchor]! } : p,
      );
      const problems = [...chain.problems, ...anchorProblems];
      const report: LedgerReport = {
        ok: chain.report.chain === "intact" && problems.length === 0,
        ...chain.report,
        problems,
        info: chain.entryInfo,
      };
      if (report.chain === "intact") intact.push({ ledgerId: l.ledgerId, entries: chain.entries });
      return { ledgerId: l.ledgerId, report };
    });

  const problems: VaultLedgerProblem[] = [];
  const info: LedgerInfo[] = [];
  const inScope = scopeOf(input.noteIds);
  const hashes = new TextHashes();
  if (intact.length === 0 && (input.revisions || input.notes))
    info.push({ code: "revisions-not-checked" });
  if (intact.length > 0 && input.revisions) {
    const states = intact.map(({ ledgerId, entries }) => ({
      ledgerId,
      state: revisionStates(entries),
    }));
    const recordedBy = (key: string): { ledgerId: string; s: RevState }[] =>
      states.flatMap(({ ledgerId, state }) => {
        const s = state.get(key);
        return s && s.sha !== null ? [{ ledgerId, s }] : [];
      });
    const removed = (key: string): boolean =>
      states.some(({ state }) => state.get(key)?.removed === true);
    const found: Extract<VaultLedgerProblem, { readonly noteId: string }>[] = [];
    const after: { code: "revision-present-after-removal"; noteId: string; revId: string }[] = [];
    const present = new Set<string>();
    for (const r of input.revisions) {
      if (!inScope(r.noteId)) continue;
      const key = keyOf(r.noteId, r.revId);
      present.add(key);
      const by = recordedBy(key);
      const first = by[0];
      if (!first) found.push({ code: "revision-not-recorded", noteId: r.noteId, revId: r.revId });
      else if (!by.some((b) => b.s.sha === hashes.of(r.text)))
        found.push({
          code: "content-mismatch",
          noteId: r.noteId,
          revId: r.revId,
          ledgerId: first.ledgerId,
          seq: first.s.seq,
        });
      else if (removed(key))
        after.push({ code: "revision-present-after-removal", noteId: r.noteId, revId: r.revId });
    }
    const seen = new Set<string>();
    for (const { state } of states)
      for (const [key, s] of state) {
        if (seen.has(key)) continue;
        seen.add(key);
        const first = recordedBy(key)[0];
        if (first && inScope(s.noteId) && !removed(key) && !present.has(key))
          found.push({
            code: "revision-missing",
            noteId: s.noteId,
            revId: s.revId,
            ledgerId: first.ledgerId,
            seq: first.s.seq,
          });
      }
    problems.push(...found.sort(revOrder));
    info.push(...after.sort(revOrder));
  }
  if (intact.length > 0 && input.notes) {
    const standings = intact.map(({ entries }) => standingNoteHashes(entries));
    const edited = input.notes
      .filter((n) => inScope(n.noteId))
      .filter((n) => {
        const standing = standings.flatMap((s) => s.get(n.noteId) ?? []);
        return standing.length > 0 && !standing.includes(hashes.of(n.text));
      })
      .map((n) => n.noteId)
      .sort(byteCmp);
    for (const noteId of edited) info.push({ code: "unsnapshotted-edits", noteId });
  }
  // A receipt or head file naming a ledger the vault does not have: the ledger was removed (or never synced here).
  receipts.forEach((r, anchor) => {
    if (!r) info.push({ code: "anchor-unreadable", anchor });
    else if (!known.has(r.ledgerId)) problems.push({ code: "anchor-ledger-missing", anchor });
  });
  for (const ledgerId of [...(input.unreadableHeads ?? [])].sort(byteCmp))
    problems.push({ code: "head-unreadable", ledgerId });
  return {
    ok: reports.every((l) => l.report.ok) && problems.length === 0,
    ledgers: reports,
    broken: reports.filter((l) => l.report.chain !== "intact").map((l) => l.ledgerId),
    problems,
    info,
  };
}
