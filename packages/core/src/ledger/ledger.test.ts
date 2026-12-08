import { describe, expect, it } from "vitest";
import {
  appendLedgerLines,
  contentHash,
  entryHash,
  formatLedgerLine,
  genesisLine,
  parseLedgerLine,
  parseReceipt,
  receiptLine,
  ZERO_HASH,
  type LedgerEvent,
} from "./format";
import { verifyLedger } from "./verify";
import { planLedgerCatchUp, verifyBackendLedger } from "./writer";
import { MemoryBackend } from "../storage/memory";

const LEDGER = "01JFQ0A1B2C3D4E5F6G7H8J9KM";
const A = "01JFQ1AAAAAAAAAAAAAAAAAAAA";
const B = "01JFQ1BBBBBBBBBBBBBBBBBBBB";
const T0 = 1767225600000;

function build(events: readonly LedgerEvent[]): string[] {
  const g = genesisLine(LEDGER, T0);
  const next = appendLedgerLines({ seq: 0, entryHash: entryHash(g) }, events, T0 + 1000);
  return [g, ...next.lines];
}
const bytes = (lines: readonly string[]): string => lines.map((l) => `${l}\n`).join("");
const save = (noteId: string, revId: string, text: string): LedgerEvent => ({
  kind: "save",
  noteId,
  revId,
  contentSha256: contentHash(text),
});

describe("ledger lines", () => {
  it("writes genesis and chained lines that verify", () => {
    const lines = build([save(A, "1", "a1\n"), { kind: "purge", noteId: A }]);
    expect(lines[0]).toBe(`PL1 0 ${String(T0)} genesis ${LEDGER} - - - ${ZERO_HASH}`);
    expect(lines[1]).toBe(
      `PL1 1 ${String(T0 + 1000)} save ${A} 1 ${contentHash("a1\n")} - ${entryHash(lines[0]!)}`,
    );
    expect(lines[2]).toBe(`PL1 2 ${String(T0 + 1000)} purge ${A} - - - ${entryHash(lines[1]!)}`);
    const report = verifyLedger(bytes(lines), { ledgerId: LEDGER, revisions: [], notes: [] });
    expect(report.ok).toBe(true);
    expect(report.head).toEqual({ seq: 2, entryHash: entryHash(lines[2]!) });
  });

  it("round-trips through the parser and refuses values outside the format", () => {
    const line = build([save(A, "r.1_x-2", "x")])[1]!;
    const e = parseLedgerLine(line);
    expect(typeof e).toBe("object");
    if (typeof e !== "string") expect(formatLedgerLine(e)).toBe(line);
    expect(parseLedgerLine(`PL2 ${line.slice(4)}`)).toBe("unsupported-version");
    expect(parseLedgerLine(line.replace("save", "edit"))).toBe("syntax");
    const base = parseLedgerLine(line);
    if (typeof base === "string") throw new Error("unreadable");
    expect(() => formatLedgerLine({ ...base, revId: "-" })).toThrow();
    expect(() => formatLedgerLine({ ...base, noteId: A.toLowerCase() })).toThrow();
    expect(() => formatLedgerLine({ ...base, kind: "purge" })).toThrow();
    expect(() => formatLedgerLine({ ...base, seq: 1.5 })).toThrow();
  });

  it("writes receipts the verifier reads", () => {
    const lines = build([save(A, "1", "a")]);
    const head = { seq: 1, entryHash: entryHash(lines[1]!) };
    const receipt = receiptLine(LEDGER, head, T0 + 1000);
    expect(receipt).toBe(`postapad-ledger ${LEDGER} 1 ${head.entryHash} 2026-01-01T00:00:01.000Z`);
    expect(parseReceipt(receipt)).toEqual({ ledgerId: LEDGER, ...head });
    expect(parseReceipt(receipt.toUpperCase())).toBeNull();
    expect(verifyLedger(bytes(lines), { ledgerId: LEDGER, anchors: [receipt] }).ok).toBe(true);
  });
});

describe("planLedgerCatchUp", () => {
  const rev = (noteId: string, revId: string, at: number, text: string) => ({
    noteId,
    revId,
    at,
    contentSha256: contentHash(text),
  });

  it("backfills a new ledger in note id order, oldest revision first", () => {
    const events = planLedgerCatchUp(
      [genesisLine(LEDGER, T0)],
      [rev(B, "1", 5, "b"), rev(A, "9", 2, "a9"), rev(A, "10", 2, "a10"), rev(A, "3", 1, "a3")],
    );
    expect(events.map((e) => (e.kind === "purge" ? "" : `${e.noteId} ${e.revId}`))).toEqual([
      `${A} 3`,
      `${A} 10`, // same time: revision id in byte order
      `${A} 9`,
      `${B} 1`,
    ]);
    expect(events.every((e) => e.kind === "backfill")).toBe(true);
  });

  it("continues an existing ledger: only what changed while it was off", () => {
    const lines = build([save(A, "1", "a1"), save(A, "2", "a2"), save(B, "1", "b1")]);
    const events = planLedgerCatchUp(
      lines,
      [rev(A, "1", 1, "a1"), rev(A, "3", 3, "a3")], // A/2 pruned meanwhile, B purged
    );
    expect(events).toEqual([
      { kind: "prune", noteId: A, revId: "2", contentSha256: contentHash("a2"), late: true },
      { kind: "backfill", noteId: A, revId: "3", contentSha256: contentHash("a3") },
      { kind: "purge", noteId: B, late: true },
    ]);
    const after = appendLedgerLines(
      { seq: lines.length - 1, entryHash: entryHash(lines.at(-1)!) },
      events,
      T0 + 5000,
    );
    const report = verifyLedger(bytes([...lines, ...after.lines]), {
      ledgerId: LEDGER,
      revisions: [
        { noteId: A, revId: "1", text: "a1" },
        { noteId: A, revId: "3", text: "a3" },
      ],
      notes: [{ noteId: A, text: "a3" }],
    });
    // The removals a catch-up found carry the author token `late` and are reported as information.
    expect(after.lines.map((l) => l.split(" ")[7])).toEqual(["late", "-", "late"]);
    expect(report).toMatchObject({
      ok: true,
      problems: [],
      info: [
        { code: "disappeared-while-not-recording", noteId: A, seq: 4 },
        { code: "disappeared-while-not-recording", noteId: B, seq: 6 },
      ],
    });
  });

  it("does not bless a revision rewritten while nothing was recording", () => {
    const lines = build([save(A, "1", "a1"), save(A, "2", "a2")]);
    const events = planLedgerCatchUp(lines, [rev(A, "1", 1, "a1"), rev(A, "2", 2, "tampered")]);
    expect(events).toEqual([
      { kind: "backfill", noteId: A, revId: "2", contentSha256: contentHash("tampered") },
    ]);
    const after = appendLedgerLines(
      { seq: lines.length - 1, entryHash: entryHash(lines.at(-1)!) },
      events,
      T0 + 5000,
    );
    const report = verifyLedger(bytes([...lines, ...after.lines]), {
      ledgerId: LEDGER,
      revisions: [
        { noteId: A, revId: "1", text: "a1" },
        { noteId: A, revId: "2", text: "tampered" },
      ],
    });
    expect(report.ok).toBe(false);
    expect(report.problems).toEqual([
      { code: "revision-rewritten", noteId: A, revId: "2", seq: 3 },
    ]);
  });

  it("purges a note with no revision left, else prunes the vanished ones in seq order", () => {
    const lines = build([
      save(B, "2", "b2"),
      save(A, "1", "a1"),
      save(B, "1", "b1"),
      save(A, "2", "a2"),
    ]);
    // Note A still exists but lost every revision: a purge, as the Rust core plans it.
    expect(planLedgerCatchUp(lines, [rev(B, "3", 9, "b3")])).toEqual([
      { kind: "purge", noteId: A, late: true },
      { kind: "prune", noteId: B, revId: "2", contentSha256: contentHash("b2"), late: true },
      { kind: "prune", noteId: B, revId: "1", contentSha256: contentHash("b1"), late: true },
      { kind: "backfill", noteId: B, revId: "3", contentSha256: contentHash("b3") },
    ]);
  });

  it("re-records a revision whose text or standing changed (reused ids after a purge)", () => {
    const lines = build([save(A, "1", "old"), { kind: "purge", noteId: A }, save(B, "1", "b")]);
    const events = planLedgerCatchUp(lines, [rev(A, "1", 1, "new"), rev(B, "1", 1, "b")]);
    expect(events).toEqual([
      { kind: "backfill", noteId: A, revId: "1", contentSha256: contentHash("new") },
    ]);
  });
});

describe("ledger in the memory backend", () => {
  it("records a vault's history so that it verifies, and catches up after a pause", async () => {
    let now = T0;
    const backend = new MemoryBackend({ now: () => (now += 1000) });
    const text = (id: string, body: string): string => `---\nid: ${id}\npostapad: 1\n---\n${body}`;
    const s = await backend.create(text(A, "one\n"));
    await backend.saveRevision(A);
    await backend.setLedgerEnabled(true);
    const w = await backend.write(A, text(A, "two\n"), { expectedRev: s.rev });
    await backend.saveRevision(A, { reason: "manual" });
    expect(await verifyBackendLedger(backend)).toMatchObject({ ok: true, chain: "intact" });

    await backend.setLedgerEnabled(false);
    await backend.write(A, text(A, "three\n"), { expectedRev: w.rev });
    await backend.saveRevision(A);
    const gap = await verifyBackendLedger(backend);
    expect(gap?.problems.map((p) => p.code)).toEqual(["revision-not-recorded"]);

    await backend.setLedgerEnabled(true);
    expect(await verifyBackendLedger(backend)).toMatchObject({ ok: true, info: [] });
    const status = await backend.ledgerStatus();
    expect(status.head?.seq).toBe(3); // genesis, backfill, save, backfill
    expect(status.headAt).toBe(now);
  });

  it("has no ledger calls without revisions", async () => {
    const backend = new MemoryBackend({ revisions: false });
    expect(backend.capabilities.ledger).toBe(false);
    await expect(backend.ledgerStatus()).rejects.toMatchObject({ code: "unsupported" });
    expect(await verifyBackendLedger(backend)).toBeNull();
  });
});
