import { MemoryBackend, createNoteText } from "@postapad/core";
import { describe, expect, it, vi } from "vitest";
import { ledgerHeadOf } from "./ledger-head";

describe("ledgerHeadOf", () => {
  it("is null while the ledger is off or has no backend support", async () => {
    expect(await ledgerHeadOf(new MemoryBackend({ ledger: false }))).toBeNull();
    expect(await ledgerHeadOf(new MemoryBackend())).toBeNull();
  });

  it("gives the seq and entry hash of the last line once the ledger is on", async () => {
    const b = new MemoryBackend();
    await b.setLedgerEnabled(true);
    const stamp = "2026-12-08T10:00:00+09:00";
    const id = "01JFD3Q8ZK7W2N5V9XGMRT4B11" as never;
    const n = await b.create(createNoteText({ id, created: stamp, updated: stamp }, "# one\n"));
    await b.saveRevision(n.id);
    const status = await b.ledgerStatus();
    const head = await ledgerHeadOf(b);
    expect(head).toEqual({ seq: status.head!.seq, hash: status.head!.entryHash });
    expect(head!.seq).toBeGreaterThan(0);
  });

  it("is null when the backend cannot answer", async () => {
    const b = new MemoryBackend();
    vi.spyOn(b, "ledgerStatus").mockRejectedValue(new Error("down"));
    expect(await ledgerHeadOf(b)).toBeNull();
  });
});
