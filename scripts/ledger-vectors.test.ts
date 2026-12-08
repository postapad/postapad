import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
// @ts-expect-error plain ESM script without type declarations
import { buildVectors, diffVectors, VECTORS_DIR } from "./ledger-vectors.mjs";

// A small reference verifier written from docs/LEDGER.md section 6, independent of the generator
// (which writes every expected report by hand). Both must agree on every case.

interface Revision {
  noteId: string;
  revId: string;
  text: string;
}
interface CaseFile {
  id: string;
  ledger: string;
  ledgerId: string;
  revisions?: Revision[];
  notes?: { noteId: string; text: string }[];
  anchors?: string[];
  noteIds?: string[];
  unreadableHeads?: string[];
  lineHashes: string[];
  report: unknown;
}
interface Entry {
  seq: number;
  kind: string;
  note: string;
  rev: string;
  sha: string;
  hash: string;
  late: boolean;
}
type Item = Record<string, string | number>;

const ZERO = "0".repeat(64);
const ULID = /^[0-7][0-9A-HJKMNP-TV-Z]{25}$/;
const NUM = /^(0|[1-9][0-9]{0,15})$/;
const REV = /^[A-Za-z0-9._-]{1,64}$/;
const HEX = /^[0-9a-f]{64}$/;
const AUTHOR = /^[A-Za-z0-9._:-]{1,128}$/;
const RECEIPT =
  /^postapad-ledger ([0-7][0-9A-HJKMNP-TV-Z]{25}) (0|[1-9][0-9]{0,15}) ([0-9a-f]{64}) [0-9]{4}-[0-9]{2}-[0-9]{2}T[0-9]{2}:[0-9]{2}:[0-9]{2}(\.[0-9]{3})?Z$/;
const CONTENT = new Set(["save", "before-restore", "restore", "backfill"]);
const KINDS = new Set([...CONTENT, "genesis", "prune", "purge"]);

const sha = (data: string | Uint8Array): string => createHash("sha256").update(data).digest("hex");
const num = (s: string): boolean => NUM.test(s) && Number(s) <= Number.MAX_SAFE_INTEGER;
const byteCmp = (a: string, b: string): number => (a < b ? -1 : a > b ? 1 : 0);

/** Parses a line of printable ASCII; returns an error code or the entry fields. */
function parse(text: string): string | string[] {
  const f = text.split(" ");
  const version = f[0] ?? "";
  if (/^PL[1-9][0-9]*$/.test(version) && version !== "PL1") return "unsupported-version";
  if (f.length !== 9 || version !== "PL1") return "syntax";
  const [, seq = "", at = "", kind = "", note = "", rev = "", hash = "", author = "", prev = ""] =
    f;
  if (!num(seq) || !num(at) || !KINDS.has(kind) || !ULID.test(note)) return "syntax";
  if (!AUTHOR.test(author) || !HEX.test(prev)) return "syntax";
  const absent = rev === "-" && hash === "-";
  const present = rev !== "-" && REV.test(rev) && HEX.test(hash);
  if (kind === "genesis" || kind === "purge" ? !absent : !present) return "syntax";
  return f;
}

interface LedgerReport {
  ok: boolean;
  chain: string;
  problems: Item[];
  [member: string]: unknown;
}

/** Verifies one ledger (6.1 to 6.5); the verified prefix is also copied to `out`. */
function verify(
  bytes: Buffer,
  c: Omit<CaseFile, "id" | "ledger" | "lineHashes" | "report">,
  out?: Entry[],
): LedgerReport {
  const parts: Buffer[] = [];
  let start = 0;
  for (let i = 0; i < bytes.length; i++)
    if (bytes[i] === 0x0a) {
      parts.push(bytes.subarray(start, i));
      start = i + 1;
    }
  const incompleteTail = start < bytes.length;
  if (incompleteTail) parts.push(bytes.subarray(start));

  const entries: Entry[] = [];
  let ledgerId: string | null = null;
  let brokenAt: { line: number; code: string } | null =
    bytes.length === 0 ? { line: 0, code: "empty" } : null;
  for (let i = 0; i < parts.length && !brokenAt; i++) {
    const part = parts[i] as Buffer;
    const fail = (code: string): void => {
      brokenAt = { line: i, code };
    };
    if (incompleteTail && i === parts.length - 1) {
      fail("incomplete-line");
      break;
    }
    if (part.some((b) => b < 0x20 || b > 0x7e)) {
      fail("bad-bytes");
      break;
    }
    const text = part.toString("latin1");
    const f = parse(text);
    if (typeof f === "string") {
      fail(f);
      break;
    }
    const [, seq = "", , kind = "", note = "", rev = "", hash = "", author = "", prev = ""] = f;
    if (i === 0 && kind === "genesis") ledgerId = note;
    if (Number(seq) !== i) fail("seq");
    else if ((kind === "genesis") !== (i === 0)) fail("genesis");
    else if (prev !== (i === 0 ? ZERO : (entries[i - 1] as Entry).hash)) fail("prev-hash");
    else if (i === 0 && note !== c.ledgerId) fail("ledger-id");
    else
      entries.push({
        seq: i,
        kind,
        note,
        rev,
        sha: hash,
        hash: sha(part),
        late: author === "late" && (kind === "prune" || kind === "purge"),
      });
  }

  const problems: Item[] = [];
  const info: Item[] = [];
  const intact = brokenAt === null;

  // Entry checks over the verified prefix (6.2).
  const recorded = new Map<string, string>();
  const standing = new Map<string, string>();
  const late: Item[] = [];
  for (const e of entries) {
    const key = `${e.note} ${e.rev}`;
    if (e.late) late.push({ code: "disappeared-while-not-recording", noteId: e.note, seq: e.seq });
    if (CONTENT.has(e.kind)) {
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
  }

  // Revisions and notes against entries.
  const inScope = (noteId: string): boolean => c.noteIds?.includes(noteId) ?? true;
  if (!intact && (c.revisions || c.notes)) info.push({ code: "revisions-not-checked" });
  info.push(...late);
  if (intact && c.revisions) {
    const state = new Map<
      string,
      { noteId: string; revId: string; sha: string | null; seq: number; removed: boolean }
    >();
    for (const e of entries) {
      const key = `${e.note} ${e.rev}`;
      if (CONTENT.has(e.kind))
        state.set(key, { noteId: e.note, revId: e.rev, sha: e.sha, seq: e.seq, removed: false });
      else if (e.kind === "prune") {
        const s = state.get(key);
        if (s) s.removed = true;
        else state.set(key, { noteId: e.note, revId: e.rev, sha: null, seq: e.seq, removed: true });
      } else if (e.kind === "purge")
        for (const s of state.values()) if (s.noteId === e.note) s.removed = true;
    }
    const found: Item[] = [];
    const after: Item[] = [];
    const present = new Set<string>();
    for (const r of c.revisions) {
      if (!inScope(r.noteId)) continue;
      const key = `${r.noteId} ${r.revId}`;
      present.add(key);
      const s = state.get(key);
      if (!s || s.sha === null)
        found.push({ code: "revision-not-recorded", noteId: r.noteId, revId: r.revId });
      else if (sha(r.text) !== s.sha)
        found.push({ code: "content-mismatch", noteId: r.noteId, revId: r.revId, seq: s.seq });
      else if (s.removed)
        after.push({ code: "revision-present-after-removal", noteId: r.noteId, revId: r.revId });
    }
    for (const [key, s] of state)
      if (inScope(s.noteId) && s.sha !== null && !s.removed && !present.has(key))
        found.push({ code: "revision-missing", noteId: s.noteId, revId: s.revId, seq: s.seq });
    const order = (a: Item, b: Item): number =>
      byteCmp(String(a.noteId), String(b.noteId)) || byteCmp(String(a.revId), String(b.revId));
    problems.push(...found.sort(order));
    info.push(...after.sort(order));
  }
  if (intact && c.notes) {
    const last = new Map<string, { rev: string; sha: string }>();
    for (const e of entries) {
      if (CONTENT.has(e.kind)) last.set(e.note, { rev: e.rev, sha: e.sha });
      else if (e.kind === "purge" || (e.kind === "prune" && last.get(e.note)?.rev === e.rev))
        last.delete(e.note);
    }
    const edited = c.notes
      .filter((n) => inScope(n.noteId))
      .filter((n) => {
        const l = last.get(n.noteId);
        return l !== undefined && l.sha !== sha(n.text);
      })
      .map((n) => n.noteId)
      .sort(byteCmp);
    for (const noteId of edited) info.push({ code: "unsnapshotted-edits", noteId });
  }

  // Anchors.
  (c.anchors ?? []).forEach((a, anchor) => {
    const m = RECEIPT.exec(a);
    if (!m) info.push({ code: "anchor-unreadable", anchor });
    else if (m[1] !== c.ledgerId) info.push({ code: "anchor-other-ledger", anchor });
    else {
      const seq = Number(m[2]);
      if (seq >= entries.length) problems.push({ code: "anchor-not-reached", anchor, seq });
      else if ((entries[seq] as Entry).hash !== m[3])
        problems.push({ code: "anchor-mismatch", anchor, seq });
    }
  });

  out?.push(...entries);
  const finalBreak = brokenAt as { line: number; code: string } | null;
  const tip = entries.at(-1);
  return {
    ok: intact && problems.length === 0,
    ledgerId,
    lines: parts.length,
    verified: entries.length,
    chain:
      finalBreak === null
        ? "intact"
        : finalBreak.code === "unsupported-version"
          ? "unsupported"
          : "broken",
    head: tip ? { seq: tip.seq, entryHash: tip.hash } : null,
    brokenAt: finalBreak,
    problems,
    info,
  };
}

interface VaultCase {
  ledgers: { ledgerId: string; ledger: string; lineHashes: string[] }[];
  revisions?: Revision[];
  notes?: { noteId: string; text: string }[];
  anchors?: string[];
  noteIds?: string[];
  unreadableHeads?: string[];
  report: unknown;
}
interface State {
  sha: string | null;
  seq: number;
  removed: boolean;
}

/** Verifies every ledger of a vault and checks revisions against the union of intact ledgers (6.6). */
function verifyVault(dir: string, c: VaultCase): unknown {
  const anchors = c.anchors ?? [];
  const receipts = anchors.map((a) => RECEIPT.exec(a));
  const known = new Set(c.ledgers.map((l) => l.ledgerId));
  const intact: { ledgerId: string; entries: Entry[] }[] = [];
  const ledgers = [...c.ledgers]
    .sort((a, b) => byteCmp(a.ledgerId, b.ledgerId))
    .map((l) => {
      const mine = receipts.flatMap((m, i) => (m?.[1] === l.ledgerId ? [i] : []));
      const entries: Entry[] = [];
      const report = verify(
        readFileSync(join(dir, l.ledger)),
        { ledgerId: l.ledgerId, anchors: mine.map((i) => anchors[i] as string) },
        entries,
      );
      for (const p of report.problems)
        if (typeof p.anchor === "number") p.anchor = mine[p.anchor] as number;
      if (report.chain === "intact") intact.push({ ledgerId: l.ledgerId, entries });
      return { ledgerId: l.ledgerId, report };
    });

  const problems: Item[] = [];
  const info: Item[] = [];
  const inScope = (noteId: string): boolean => c.noteIds?.includes(noteId) ?? true;
  if (intact.length === 0 && (c.revisions || c.notes)) info.push({ code: "revisions-not-checked" });
  if (intact.length > 0 && c.revisions) {
    const states = intact.map(({ ledgerId, entries }) => {
      const state = new Map<string, State>();
      for (const e of entries) {
        const key = `${e.note} ${e.rev}`;
        if (CONTENT.has(e.kind)) state.set(key, { sha: e.sha, seq: e.seq, removed: false });
        else if (e.kind === "prune") {
          const st = state.get(key);
          if (st) st.removed = true;
          else state.set(key, { sha: null, seq: e.seq, removed: true });
        } else if (e.kind === "purge")
          for (const [k, st] of state) if (k.startsWith(`${e.note} `)) st.removed = true;
      }
      return { ledgerId, state };
    });
    const recordedBy = (key: string): { ledgerId: string; st: State }[] =>
      states.flatMap(({ ledgerId, state }) => {
        const st = state.get(key);
        return st && st.sha !== null ? [{ ledgerId, st }] : [];
      });
    const removed = (key: string): boolean => states.some(({ state }) => state.get(key)?.removed);
    const found: Item[] = [];
    const after: Item[] = [];
    const present = new Set<string>();
    for (const r of c.revisions) {
      if (!inScope(r.noteId)) continue;
      const key = `${r.noteId} ${r.revId}`;
      present.add(key);
      const by = recordedBy(key);
      const first = by[0];
      if (!first) found.push({ code: "revision-not-recorded", noteId: r.noteId, revId: r.revId });
      else if (!by.some((b) => b.st.sha === sha(r.text)))
        found.push({
          code: "content-mismatch",
          noteId: r.noteId,
          revId: r.revId,
          ledgerId: first.ledgerId,
          seq: first.st.seq,
        });
      else if (removed(key))
        after.push({ code: "revision-present-after-removal", noteId: r.noteId, revId: r.revId });
    }
    const keys = new Set(states.flatMap(({ state }) => [...state.keys()]));
    for (const key of keys) {
      const [noteId = "", revId = ""] = key.split(" ");
      const first = recordedBy(key)[0];
      if (first && inScope(noteId) && !removed(key) && !present.has(key))
        found.push({
          code: "revision-missing",
          noteId,
          revId,
          ledgerId: first.ledgerId,
          seq: first.st.seq,
        });
    }
    const order = (a: Item, b: Item): number =>
      byteCmp(String(a.noteId), String(b.noteId)) || byteCmp(String(a.revId), String(b.revId));
    problems.push(...found.sort(order));
    info.push(...after.sort(order));
  }
  if (intact.length > 0 && c.notes) {
    const lasts = intact.map(({ entries }) => {
      const last = new Map<string, { rev: string; sha: string }>();
      for (const e of entries) {
        if (CONTENT.has(e.kind)) last.set(e.note, { rev: e.rev, sha: e.sha });
        else if (e.kind === "purge" || (e.kind === "prune" && last.get(e.note)?.rev === e.rev))
          last.delete(e.note);
      }
      return last;
    });
    const edited = c.notes
      .filter((n) => inScope(n.noteId))
      .filter((n) => {
        const standing = lasts.flatMap((l) => l.get(n.noteId)?.sha ?? []);
        return standing.length > 0 && !standing.includes(sha(n.text));
      })
      .map((n) => n.noteId)
      .sort(byteCmp);
    for (const noteId of edited) info.push({ code: "unsnapshotted-edits", noteId });
  }
  receipts.forEach((m, anchor) => {
    if (!m) info.push({ code: "anchor-unreadable", anchor });
    else if (!known.has(m[1] as string)) problems.push({ code: "anchor-ledger-missing", anchor });
  });
  for (const ledgerId of [...(c.unreadableHeads ?? [])].sort(byteCmp))
    problems.push({ code: "head-unreadable", ledgerId });
  return {
    ok: ledgers.every((l) => l.report.ok) && problems.length === 0,
    ledgers,
    broken: ledgers.filter((l) => l.report.chain !== "intact").map((l) => l.ledgerId),
    problems,
    info,
  };
}

const manifest = JSON.parse(readFileSync(join(VECTORS_DIR, "manifest.json"), "utf8")) as {
  cases: string[];
  vaultCases: string[];
};

describe("ledger vectors", () => {
  it("match the reference generator byte for byte", () => {
    expect(diffVectors(VECTORS_DIR)).toEqual([]);
  });

  it("are deterministic", () => {
    const a = buildVectors() as Map<string, Buffer>;
    const b = buildVectors() as Map<string, Buffer>;
    expect([...a.keys()]).toEqual([...b.keys()]);
    for (const [k, v] of a) expect(v.equals(b.get(k) as Buffer)).toBe(true);
  });

  it("cover every break code, problem code and info code", () => {
    const codes = new Set<string>();
    for (const id of manifest.cases) {
      const c = JSON.parse(readFileSync(join(VECTORS_DIR, "cases", `${id}.json`), "utf8")) as {
        report: { brokenAt: { code: string } | null; problems: Item[]; info: Item[] };
      };
      if (c.report.brokenAt) codes.add(c.report.brokenAt.code);
      for (const p of [...c.report.problems, ...c.report.info]) codes.add(String(p.code));
    }
    expect([...codes].sort()).toEqual(
      [
        "empty",
        "incomplete-line",
        "bad-bytes",
        "unsupported-version",
        "syntax",
        "seq",
        "genesis",
        "prev-hash",
        "ledger-id",
        "prune-mismatch",
        "content-mismatch",
        "revision-missing",
        "revision-not-recorded",
        "anchor-mismatch",
        "anchor-not-reached",
        "revisions-not-checked",
        "revision-present-after-removal",
        "unsnapshotted-edits",
        "anchor-unreadable",
        "anchor-other-ledger",
        "revision-rewritten",
        "disappeared-while-not-recording",
      ].sort(),
    );
  });

  for (const id of manifest.cases)
    it(`case ${id}: the reference verifier gives the expected report`, () => {
      const c = JSON.parse(
        readFileSync(join(VECTORS_DIR, "cases", `${id}.json`), "utf8"),
      ) as CaseFile;
      const bytes = readFileSync(join(VECTORS_DIR, "cases", c.ledger));
      const hashes: string[] = [];
      let start = 0;
      for (let i = 0; i <= bytes.length; i++)
        if (i === bytes.length ? start < i : bytes[i] === 0x0a) {
          hashes.push(sha(bytes.subarray(start, i)));
          start = i + 1;
        }
      expect(hashes).toEqual(c.lineHashes);
      expect(verify(bytes, c)).toEqual(c.report);
    });

  for (const id of manifest.vaultCases)
    it(`vault case ${id}: the reference verifier gives the expected report`, () => {
      const dir = join(VECTORS_DIR, "vault", id);
      const c = JSON.parse(readFileSync(join(dir, "case.json"), "utf8")) as VaultCase;
      for (const l of c.ledgers)
        expect(l.lineHashes).toEqual(
          readFileSync(join(dir, l.ledger))
            .toString("latin1")
            .split("\n")
            .slice(0, -1)
            .map((line) => sha(Buffer.from(line, "latin1"))),
        );
      expect(verifyVault(dir, c)).toEqual(c.report);
    });
});
