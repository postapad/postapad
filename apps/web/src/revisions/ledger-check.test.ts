import { MemoryBackend, createNoteText, receiptLine } from "@postapad/core";
import { beforeEach, describe, expect, it, vi } from "vitest";

const holder = vi.hoisted((): { backend: unknown } => ({ backend: null }));
const git = vi.hoisted(() => ({
  anchors: [] as string[],
  failed: false,
  asked: [] as (readonly string[] | undefined)[],
}));
vi.mock("./state", () => ({ revisionBackend: () => holder.backend }));
vi.mock("./git-anchors", () => ({
  connectedGitAnchors: (ids?: readonly string[]) => {
    git.asked.push(ids);
    return Promise.resolve({ anchors: git.anchors, failed: git.failed });
  },
}));

import {
  asVaultReport,
  MAX_LISTED,
  capLines,
  checkLedger,
  currentReceipt,
  ledgerSupported,
  receiptsOf,
} from "./ledger-check";

const CREATED = "2026-12-08T10:00:00+09:00";
let seq = 0;
/** A note text with a fresh valid id. */
const fresh = (body: string): string =>
  createNoteText(
    {
      id: `01JFD3Q8ZK7W2N5V9XGMRT${String(1000 + seq++).slice(-4)}` as never,
      created: CREATED,
      updated: CREATED,
    },
    body,
  );

let b: MemoryBackend;

/** A note with two snapshots (text changes in between). */
async function noteWithRevisions(text: string): Promise<string> {
  const n = await b.create(fresh(text));
  await b.saveRevision(n.id);
  const w = await b.write(n.id, `${text}\nmore`, { expectedRev: n.rev });
  await b.saveRevision(w.id);
  return n.id;
}

beforeEach(async () => {
  git.anchors = [];
  git.failed = false;
  git.asked = [];
  b = new MemoryBackend();
  holder.backend = b;
  await b.setLedgerEnabled(true);
});

describe("checkLedger", () => {
  it("hides the ledger for a backend without it", () => {
    holder.backend = new MemoryBackend({ ledger: false });
    expect(ledgerSupported()).toBe(false);
  });

  it("reports no ledger before one exists", async () => {
    holder.backend = new MemoryBackend();
    expect(await checkLedger(null, "")).toEqual({ kind: "no-ledger" });
  });

  it("passes an untouched history, for the vault and for one note", async () => {
    const id = await noteWithRevisions("alpha");
    await noteWithRevisions("beta");
    const vault = await checkLedger(null, "");
    expect(vault.kind === "checked" && vault.report.ok).toBe(true);
    expect(vault.kind === "checked" && vault.revisions).toBe(4);
    const one = await checkLedger(id, "");
    expect(one.kind === "checked" && one.report.ok).toBe(true);
    expect(one.kind === "checked" && one.revisions).toBe(2);
  });

  it("includes notes in the trash", async () => {
    const id = await noteWithRevisions("gone soon");
    await b.trash(id);
    const r = await checkLedger(null, "");
    expect(r.kind === "checked" && r.report.ok).toBe(true);
    expect(r.kind === "checked" && r.revisions).toBe(2);
  });

  it("finds a broken chain", async () => {
    await noteWithRevisions("alpha");
    const stored = await b.readLedger();
    const lines = stored.text.split("\n");
    lines[1] = lines[1]!.replace(/^(PL1 1 )\d+/, "$11"); // edit the time of entry 1
    vi.spyOn(b, "readLedger").mockResolvedValue({
      ledgerId: stored.ledgerId,
      text: lines.join("\n"),
    });
    const r = await checkLedger(null, "");
    expect(r.kind).toBe("checked");
    if (r.kind !== "checked") return;
    expect(r.report.ok).toBe(false);
    expect(r.report.chain).toBe("broken");
    expect(r.report.brokenAt?.code).toBe("prev-hash");
  });

  it("matches a good receipt and flags one that does not match", async () => {
    await noteWithRevisions("alpha");
    const receipt = await currentReceipt();
    expect(receipt).toMatch(/^postapad-ledger [0-9A-Z]{26} \d+ [0-9a-f]{64} \d{4}-/);
    const good = await checkLedger(null, receipt!);
    expect(good.kind === "checked" && good.report.ok && good.receipts).toBe(1);

    const s = await b.ledgerStatus();
    const bad = receiptLine(s.ledgerId!, { seq: 1, entryHash: "0".repeat(63) + "1" }, 0);
    const r = await checkLedger(null, `${receipt}\n${bad}\nnot a receipt`);
    expect(r.kind).toBe("checked");
    if (r.kind !== "checked") return;
    expect(r.report.ok).toBe(false);
    expect(r.report.problems.map((p) => p.code)).toContain("anchor-mismatch");
    expect(r.report.info.map((i) => i.code)).toContain("anchor-unreadable");
  });
});

describe("git anchors", () => {
  it("also checks the heads the connected repository holds, for this device's ledger", async () => {
    await noteWithRevisions("alpha");
    const s = await b.ledgerStatus();
    git.anchors = [receiptLine(s.ledgerId!, s.head!, s.headAt!)];
    const r = await checkLedger(null, "");
    expect(git.asked).toEqual([[s.ledgerId]]);
    expect(r.kind === "checked" && r.report.ok).toBe(true);
    expect(r.kind === "checked" && r.gitAnchors).toBe(1);
    expect(r.kind === "checked" && r.receipts).toBe(0);
  });

  it("flags a repository head the history no longer reaches", async () => {
    await noteWithRevisions("alpha");
    const s = await b.ledgerStatus();
    git.anchors = [
      receiptLine(s.ledgerId!, { seq: s.head!.seq + 5, entryHash: "1".repeat(64) }, 0),
    ];
    const r = await checkLedger(null, "");
    expect(r.kind === "checked" && r.report.ok).toBe(false);
    expect(r.kind === "checked" && r.report.problems.map((p) => p.code)).toContain(
      "anchor-not-reached",
    );
  });

  it("does not count a head twice when the user pasted the same receipt", async () => {
    await noteWithRevisions("alpha");
    const receipt = (await currentReceipt())!;
    git.anchors = [receipt];
    const r = await checkLedger(null, receipt);
    expect(r.kind === "checked" && r.receipts).toBe(1);
    expect(r.kind === "checked" && r.gitAnchors).toBe(0);
  });

  it("runs without anchors when none are found", async () => {
    await noteWithRevisions("alpha");
    const r = await checkLedger(null, "");
    expect(r.kind === "checked" && r.gitAnchors).toBe(0);
  });
});

describe("folder vault through the sidecar", () => {
  const L1 = "01JFQ0A1B2C3D4E5F6G7H8J9KM";
  const r1 = receiptLine(L1, { seq: 1, entryHash: "a".repeat(64) }, 0);
  const r2 = receiptLine(L1, { seq: 2, entryHash: "b".repeat(64) }, 0);
  const okReport = {
    ok: true,
    ledgers: [{ ledgerId: L1, report: { ok: true } }],
    broken: [],
    problems: [],
    info: [],
  };
  /** A backend that has the ledger status but no `readLedger`: it verifies through `ledgerVerify`. */
  function sidecar(answer: unknown) {
    const verify = vi.fn<(o?: unknown) => Promise<unknown>>(() => Promise.resolve(answer));
    holder.backend = {
      capabilities: { ledger: true },
      ledgerStatus: () =>
        Promise.resolve({ enabled: true, ledgerId: "L1", head: null, headAt: null }),
      ledgerVerify: verify,
    };
    return verify;
  }

  it("shows the ledger UI for a backend that can only verify", () => {
    sidecar(okReport);
    expect(ledgerSupported()).toBe(true);
  });

  it("asks the sidecar to verify every ledger, with pasted receipts and repository heads", async () => {
    const verify = sidecar(okReport);
    git.anchors = [r2];
    const r = await checkLedger(null, r1);
    expect(verify).toHaveBeenCalledWith({ anchors: [r1, r2] });
    expect(git.asked).toEqual([undefined]);
    expect(r).toEqual({
      kind: "vault",
      report: okReport,
      receipts: 1,
      gitAnchors: 1,
      gitFailed: false,
    });
  });

  it("counts only readable receipts of a ledger of this vault", async () => {
    sidecar(okReport);
    const other = receiptLine(
      "01JFQ0Z9Y8X7W6V5T4S3R2Q1PN",
      { seq: 1, entryHash: "c".repeat(64) },
      0,
    );
    const r = await checkLedger(null, `${r1}\nnot a receipt\n${other}`);
    expect(r.kind === "vault" && r.receipts).toBe(1);
  });

  it("says when the repository could not be read", async () => {
    sidecar(okReport);
    git.failed = true;
    const r = await checkLedger(null, "");
    expect(r.kind === "vault" && r.gitFailed).toBe(true);
  });

  it("reports no ledger, with the receipts that name a missing one", async () => {
    sidecar({
      ...okReport,
      ok: false,
      ledgers: [],
      problems: [{ code: "anchor-ledger-missing", anchor: 0 }],
    });
    expect(await checkLedger(null, r1)).toEqual({ kind: "no-ledger", missingAnchors: 1 });
  });

  it("limits the sidecar check to one note", async () => {
    const verify = sidecar(okReport);
    await checkLedger("01jf8z6q3w5x7y9a1b2c3d4e5f", "");
    expect(verify).toHaveBeenCalledWith({
      anchors: [],
      noteIds: ["01JF8Z6Q3W5X7Y9A1B2C3D4E5F"],
    });
  });

  it("reports no ledger when the vault has none, and rejects an answer of the wrong shape", async () => {
    sidecar({ ...okReport, ledgers: [] });
    expect(await checkLedger(null, "")).toEqual({ kind: "no-ledger" });
    sidecar({ nonsense: true });
    await expect(checkLedger(null, "")).rejects.toThrow();
  });

  it("recognises the vault report shape", () => {
    expect(asVaultReport(okReport)).toBe(okReport);
    expect(asVaultReport(null)).toBeNull();
    expect(asVaultReport({ ...okReport, ledgers: "x" })).toBeNull();
  });
});

describe("helpers", () => {
  it("reads one receipt per non-empty line", () => {
    expect(receiptsOf(" a \r\n\n b\n")).toEqual(["a", "b"]);
  });
  it("caps the listed lines", () => {
    const many = Array.from({ length: MAX_LISTED + 5 }, (_, i) => i);
    expect(capLines(many)).toEqual({ shown: many.slice(0, MAX_LISTED), more: 5 });
    expect(capLines([1, 2])).toEqual({ shown: [1, 2], more: 0 });
  });
});
