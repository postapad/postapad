import { describe, expect, it } from "vitest";
import { isStorageError, type StorageEvent } from "@postapad/core";
import {
  isCancelled,
  isOutcomeUnknown,
  SidecarBackend,
  SidecarLink,
  SidecarStorageError,
  type LedgerMemo,
  type LedgerMemory,
} from "../src/index";
import { FakeTransport, ID, makeHello, record, setup, summary } from "./fake";

const text = `---\nid: ${ID}\n---\nhello\n`;

describe("requests", () => {
  it("numbers requests uniquely across connections and sends them in call order", async () => {
    const { transport, backends } = setup({}, [1, 2]);
    transport.handler = (f) => {
      transport.ok(f, []);
    };
    await Promise.all([
      backends[0]!.list(),
      backends[1]!.list({ in: "trash" }),
      backends[0]!.listGroups(),
    ]);
    expect(transport.sent.map((f) => f.id)).toEqual([1, 2, 3]);
    expect(transport.sent.map((f) => f.conn)).toEqual([1, 2, 1]);
    expect(transport.sent[1]!.params).toEqual({ in: "trash" });
  });

  it("matches responses by id, not by position", async () => {
    const { transport, backend } = setup();
    const a = backend.read(ID);
    const b = backend.listGroups();
    const [first, second] = transport.sent;
    transport.ok(second!, ["g"]);
    transport.ok(first!, record("r1", text));
    expect((await a).rev).toBe("r1");
    expect(await b).toEqual(["g"]);
  });

  it("maps wire errors to StorageError and keeps currentRev and detail", async () => {
    const { transport, backend } = setup();
    transport.handler = (f) => {
      if (f.method === "write") transport.fail(f, "conflict", { currentRev: "r9" });
      else if (f.method === "read") transport.fail(f, "bad-params");
      else if (f.method === "list") transport.fail(f, "unknown-method");
      else transport.fail(f, "internal", { detail: "io" });
    };
    const conflict = await backend.write(ID, text, { expectedRev: "r1" }).catch((e: unknown) => e);
    expect(isStorageError(conflict, "conflict")).toBe(true);
    expect((conflict as SidecarStorageError).currentRev).toBe("r9");
    expect(isStorageError(await backend.read(ID).catch((e: unknown) => e), "invalid-input")).toBe(
      true,
    );
    expect(isStorageError(await backend.list().catch((e: unknown) => e), "unsupported")).toBe(true);
    const internal = await backend.listGroups().catch((e: unknown) => e);
    expect(isStorageError(internal, "unavailable")).toBe(true);
    expect((internal as SidecarStorageError).detail).toBe("io");
  });

  it("rejects text with a lone surrogate locally and sends nothing", async () => {
    const { transport, backend } = setup();
    const err = await backend.create("a\ud800b").catch((e: unknown) => e);
    expect(isStorageError(err, "invalid-input")).toBe(true);
    expect(transport.sent).toEqual([]);
  });

  it("encodes attachment bytes before returning control and decodes into a new array", async () => {
    const { transport, backend } = setup();
    const data = new Uint8Array([0, 1, 2, 250, 251, 252, 253]);
    const p = backend.putBlob(ID, "a.bin", data, { type: "x/y" });
    data.fill(9); // after the call: must have no effect
    const frame = transport.sent[0]!;
    expect(frame.params).toEqual({ noteId: ID, name: "a.bin", bytes: "AAEC+vv8/Q==", type: "x/y" });
    transport.ok(frame, { name: "a.bin" });
    await p;
    const g = backend.getBlob(ID, "a.bin");
    transport.ok(transport.sent[1]!, { bytes: "AAEC+vv8/Q==" });
    expect([...(await g)]).toEqual([0, 1, 2, 250, 251, 252, 253]);
  });

  it("readMany splits by maxReadMany, keeps order and halves on too-large", async () => {
    const { transport, backend } = setup({ maxReadMany: 3 });
    const ids = ["a", "b", "c", "d", "e"];
    transport.handler = (f) => {
      const { ids: got } = f.params as { ids: string[] };
      if (got.length === 3 && got[0] === "a") transport.fail(f, "too-large");
      else
        transport.ok(
          f,
          got.map((i) => record(`r-${i}`, i, i)),
        );
    };
    const out = await backend.readMany(ids);
    expect(out.map((r) => r?.id)).toEqual(ids);
    expect(transport.sent.map((f) => (f.params as { ids: string[] }).ids.join(""))).toEqual([
      "abc",
      "ab",
      "c",
      "de",
    ]);
    expect(await backend.readMany([])).toEqual([]);
  });

  it("createMany sends calls of maxBatchItems and translates progress to the whole job", async () => {
    const { transport, backend } = setup({ maxBatchItems: 2 });
    const items = [1, 2, 3, 4, 5].map((n) => ({ text: `t${n}` }));
    transport.handler = (f) => {
      const n = (f.params as { items: unknown[] }).items.length;
      transport.emit({ t: "progress", id: f.id, conn: f.conn, handled: 1, total: n });
      if (n > 1) transport.emit({ t: "progress", id: f.id, conn: f.conn, handled: n, total: n });
      transport.ok(
        f,
        Array.from({ length: n }, (_, i) =>
          i === 1 && n === 2 && f.id === 1
            ? { ok: false, error: { code: "already-exists", message: "x" } }
            : { ok: true, note: summary("r") },
        ),
      );
    };
    const seen: [number, number][] = [];
    const out = await backend.createMany(items, {
      chunkSize: 5000,
      onChunk: (h, t) => seen.push([h, t]),
    });
    expect(out.map((r) => r.ok)).toEqual([true, false, true, true, true]);
    const bad = out[1]!;
    expect(!bad.ok && isStorageError(bad.error, "already-exists")).toBe(true);
    expect(seen).toEqual([
      [1, 5],
      [2, 5],
      [3, 5],
      [4, 5],
      [5, 5],
    ]);
    expect(transport.sent.map((f) => (f.params as { chunkSize?: number }).chunkSize)).toEqual([
      1000, 1000, 1000,
    ]);
  });
});

describe("events", () => {
  it("delivers events before the response of the request that caused them, origin by cause", async () => {
    const { transport, backends } = setup({}, [1, 2]);
    const [a, b] = backends as [(typeof backends)[0], (typeof backends)[0]];
    const log: string[] = [];
    a.watch((e) => log.push(`a:${e.kind}:${(e as { origin: string }).origin}`));
    b.watch((e) => log.push(`b:${e.kind}:${(e as { origin: string }).origin}`));
    transport.handler = (f) => {
      transport.emit({
        t: "evt",
        cause: f.conn,
        event: { kind: "note", change: "updated", id: ID, rev: "r2" },
      });
      transport.ok(f, summary("r2"));
    };
    const p = a.write(ID, text, { expectedRev: "r1" }).then((s) => {
      log.push(`resolved:${s.rev}`);
    });
    await p;
    expect(log).toEqual(["a:note:local", "b:note:external", "resolved:r2"]);
  });

  it("keeps purged then created for the same id in order", async () => {
    const { transport, backend } = setup();
    const got: StorageEvent[] = [];
    backend.watch((e) => got.push(e));
    transport.emit({
      t: "evt",
      cause: 0,
      event: { kind: "note", change: "purged", id: ID, rev: null },
    });
    transport.emit({
      t: "evt",
      cause: 0,
      event: { kind: "note", change: "created", id: ID, rev: "r1" },
    });
    expect(got.map((e) => (e.kind === "note" ? e.change : e.kind))).toEqual(["purged", "created"]);
    expect(got.every((e) => e.origin === "external")).toBe(true);
  });

  it("exposes foreign changes separately and a throwing listener does not stop others", () => {
    const { transport, backend } = setup();
    const got: StorageEvent[] = [];
    let foreign = 0;
    backend.onForeignChanged(() => foreign++);
    backend.watch(() => {
      throw new Error("boom");
    });
    backend.watch((e) => got.push(e));
    transport.emit({ t: "evt", cause: 0, event: { kind: "foreign", change: "changed" } });
    transport.emit({ t: "evt", cause: 0, event: { kind: "group", change: "created", path: "g" } });
    expect(foreign).toBe(1);
    expect(got.map((e) => e.kind)).toEqual(["group"]);
  });

  it("stops delivering after close and fails later calls with unavailable", async () => {
    const { transport, backend } = setup();
    const got: StorageEvent[] = [];
    backend.watch((e) => got.push(e));
    await backend.close();
    await backend.close();
    transport.emit({ t: "evt", cause: 0, event: { kind: "reset" } });
    expect(got).toEqual([]);
    expect(isStorageError(await backend.list().catch((e: unknown) => e), "unavailable")).toBe(true);
    expect(transport.sent).toEqual([]);
  });
});

describe("cancellation", () => {
  it("sends a cancel for an aborted request and ends with the cancelled error", async () => {
    const { transport, backend } = setup();
    const ac = new AbortController();
    const p = backend.verify({ signal: ac.signal });
    const verify = transport.sent[0]!;
    ac.abort();
    const cancel = transport.sent[1]!;
    expect(cancel.method).toBe("$cancel");
    expect(cancel.conn).toBe(0);
    expect(cancel.params).toEqual({ conn: 1, id: verify.id });
    transport.ok(cancel, null);
    transport.fail(verify, "cancelled");
    const err = await p.catch((e: unknown) => e);
    expect(isCancelled(err)).toBe(true);
    expect(isStorageError(err, "unavailable")).toBe(true);
  });

  it("does not cancel a request that already finished and reports progress", async () => {
    const { transport, backend } = setup();
    const ac = new AbortController();
    const seen: number[] = [];
    const p = backend.verify({ signal: ac.signal, onProgress: (h) => seen.push(h) });
    const f = transport.sent[0]!;
    transport.emit({ t: "progress", id: f.id, conn: f.conn, handled: 3, total: 10 });
    transport.ok(f, { checked: 10, problems: [], changedDuringCheck: false });
    await p;
    ac.abort();
    expect(transport.methods()).toEqual(["verify"]);
    expect(seen).toEqual([3]);
  });

  it("uses the transport's own cancel when it has one", () => {
    const { transport, backend } = setup();
    const calls: [number, number][] = [];
    transport.cancel = (c, id) => calls.push([c, id]);
    const ac = new AbortController();
    void backend.listForeign({ signal: ac.signal }).catch(() => undefined);
    ac.abort();
    expect(calls).toEqual([[1, 1]]);
    expect(transport.methods()).toEqual(["listForeign"]);
  });
});

describe("crash handling", () => {
  const down = (t: ReturnType<typeof setup>["transport"], epoch: number) => {
    t.emit({ t: "link", state: "down", epoch });
  };
  const up = (t: ReturnType<typeof setup>["transport"], epoch: number) => {
    t.emit({ t: "link", state: "up", epoch });
  };

  it("refuses calls while down and delivers one reset after up", async () => {
    const { transport, backend } = setup();
    const events: StorageEvent[] = [];
    backend.watch((e) => events.push(e));
    down(transport, 1);
    const err = await backend.list().catch((e: unknown) => e);
    expect(isStorageError(err, "unavailable")).toBe(true);
    expect(transport.sent).toEqual([]);
    up(transport, 2);
    up(transport, 2);
    expect(events).toEqual([{ kind: "reset", origin: "external" }]);
    transport.handler = (f) => {
      transport.ok(f, []);
    };
    await backend.list();
  });

  it("write with unknown outcome fails once the host gives up", async () => {
    const { transport, backend } = setup();
    transport.handler = (f) => {
      if (f.method === "write") transport.fail(f, "unavailable", { detail: "outcome-unknown" });
    };
    const p = backend.write(ID, text, { expectedRev: "r1" });
    down(transport, 1);
    transport.emit({ t: "link", state: "dead", epoch: 1 });
    expect(isStorageError(await p.catch((e: unknown) => e), "unavailable")).toBe(true);
    up(transport, 2); // ignored: nothing comes back after the host gave up
    const err = await backend.list().catch((e: unknown) => e);
    expect(isStorageError(err, "unavailable")).toBe(true);
  });

  it("write with unknown outcome: stored text equal means success", async () => {
    const { transport, backend } = setup();
    transport.handler = (f) => {
      if (f.method === "write") transport.fail(f, "unavailable", { detail: "outcome-unknown" });
      else transport.ok(f, record("r2", text));
    };
    const p = backend.write(ID, text, { expectedRev: "r1" });
    down(transport, 1);
    up(transport, 2);
    const s = await p;
    expect(s.rev).toBe("r2");
    expect("text" in s).toBe(false);
    expect(transport.methods()).toEqual(["write", "read"]);
  });

  it("write with unknown outcome: unchanged rev is retried once, a changed note is a conflict", async () => {
    for (const storedRev of ["r1", "r7"]) {
      const { transport, backend } = setup();
      let writes = 0;
      transport.handler = (f) => {
        if (f.method === "write") {
          writes++;
          if (writes === 1) transport.fail(f, "unavailable", { detail: "outcome-unknown" });
          else transport.ok(f, summary("r2"));
        } else transport.ok(f, record(storedRev, "other"));
      };
      const p = backend.write(ID, text, { expectedRev: "r1" });
      down(transport, 1);
      up(transport, 2);
      if (storedRev === "r1") {
        expect((await p).rev).toBe("r2");
        expect(transport.methods()).toEqual(["write", "read", "write"]);
      } else {
        const err = await p.catch((e: unknown) => e);
        expect(isStorageError(err, "conflict")).toBe(true);
        expect((err as SidecarStorageError).currentRev).toBe("r7");
        expect(transport.methods()).toEqual(["write", "read"]);
      }
    }
  });

  it("create with unknown outcome: same stored text succeeded, other text is already-exists, missing is retried", async () => {
    const outcomes: Record<string, string> = {};
    for (const stored of ["same", "other", "missing"]) {
      const { transport, backend } = setup();
      let creates = 0;
      transport.handler = (f) => {
        if (f.method === "create") {
          creates++;
          if (creates === 1) transport.fail(f, "unavailable", { detail: "outcome-unknown" });
          else transport.ok(f, summary("r-new"));
        } else if (stored === "missing") transport.fail(f, "not-found");
        else transport.ok(f, record("r5", stored === "same" ? text : "different"));
      };
      const p = backend.create(text);
      down(transport, 1);
      up(transport, 2);
      outcomes[stored] = await p.then(
        (s) => s.rev,
        (e: unknown) => (isStorageError(e, "already-exists") ? "already-exists" : "other error"),
      );
    }
    expect(outcomes).toEqual({ same: "r5", other: "already-exists", missing: "r-new" });
  });

  it("a mutation other than write/create just reports the unknown outcome", async () => {
    const { transport, backend } = setup();
    transport.handler = (f) => {
      transport.fail(f, "unavailable", { detail: "outcome-unknown" });
    };
    const err = await backend.trash(ID).catch((e: unknown) => e);
    expect(isOutcomeUnknown(err)).toBe(true);
    expect(transport.methods()).toEqual(["trash"]);
  });

  it("closing while waiting for the restart rejects the pending write", async () => {
    const { transport, link, backend } = setup();
    transport.handler = (f) => {
      transport.fail(f, "unavailable", { detail: "outcome-unknown" });
    };
    const p = backend.write(ID, text, { expectedRev: "r1" });
    link.dispose();
    expect(isStorageError(await p.catch((e: unknown) => e), "unavailable")).toBe(true);
  });
});

describe("revision authors", () => {
  const authors = [{ kind: "device", deviceId: "dev-1", name: "민지" }] as const;
  const saved = { revision: {}, created: true, pruned: [] };

  it("are sent only to a sidecar that lists revisionAuthors", async () => {
    const { transport, backend: old } = setup();
    transport.handler = (f) => {
      transport.ok(f, saved);
    };
    await old.saveRevision(ID, { reason: "manual", authors });
    await old.restoreRevision(ID, "1", { expectedRev: "r1", authors });
    expect(transport.sent.map((f) => f.params)).toEqual([
      { noteId: ID, reason: "manual" },
      { noteId: ID, revisionId: "1", expectedRev: "r1" },
    ]);

    const t2 = new FakeTransport();
    t2.handler = (f) => {
      t2.ok(f, saved);
    };
    const hello = makeHello();
    const current = new SidecarBackend(new SidecarLink(t2), 1, {
      ...hello,
      capabilities: { ...hello.capabilities, revisionAuthors: true },
    });
    await current.saveRevision(ID, { authors });
    await current.saveRevision(ID, { authors: [] });
    await current.restoreRevision(ID, "1", { expectedRev: "r1", authors });
    expect(t2.sent.map((f) => f.params)).toEqual([
      { noteId: ID, authors },
      { noteId: ID },
      { noteId: ID, revisionId: "1", expectedRev: "r1", authors },
    ]);
  });

  it("before-ai is sent only to a sidecar that lists revisionBeforeAi, else manual", async () => {
    const { transport, backend: old } = setup();
    transport.handler = (f) => {
      transport.ok(f, saved);
    };
    await old.saveRevision(ID, { reason: "before-ai" });
    await old.saveRevision(ID, { reason: "auto" });
    expect(transport.sent.map((f) => f.params)).toEqual([
      { noteId: ID, reason: "manual" },
      { noteId: ID, reason: "auto" },
    ]);

    const t2 = new FakeTransport();
    t2.handler = (f) => {
      t2.ok(f, saved);
    };
    const hello = makeHello();
    const current = new SidecarBackend(new SidecarLink(t2), 1, {
      ...hello,
      capabilities: { ...hello.capabilities, revisionBeforeAi: true },
    });
    await current.saveRevision(ID, { reason: "before-ai" });
    expect(t2.sent.map((f) => f.params)).toEqual([{ noteId: ID, reason: "before-ai" }]);
  });

  it("are checked locally whatever the sidecar supports", async () => {
    const { transport, backend } = setup();
    const bad = [{ kind: "robot", deviceId: null, name: "x" }] as never;
    const err = await backend.saveRevision(ID, { authors: bad }).catch((e: unknown) => e);
    expect(isStorageError(err, "invalid-input")).toBe(true);
    expect(transport.sent).toEqual([]);
  });
});

describe("history ledger as a storage backend", () => {
  const head = { seq: 4, entryHash: "a".repeat(64) };
  const status = { ledgerId: "01JFD3Q8ZK7W2N5V9XGMRT4B6C", head, headAt: 1000, receipt: "PL1 r" };

  it("reports the ledger in the storage shape, and off as not enabled", async () => {
    const { transport, backend } = setup();
    transport.handler = (f) => {
      transport.ok(f, f.method === "ledgerStatus" ? status : null);
    };
    expect(await backend.ledgerStatus()).toEqual({
      enabled: true,
      ledgerId: status.ledgerId,
      head,
      headAt: 1000,
    });
    transport.handler = (f) => {
      transport.ok(f, null);
    };
    expect(await backend.ledgerStatus()).toEqual({
      enabled: false,
      ledgerId: null,
      head: null,
      headAt: null,
    });
  });

  /** A sidecar session that keeps the ledger id after appending is turned off, like the Rust vault. */
  function ledgerSidecar(transport: ReturnType<typeof setup>["transport"], known: string | null) {
    const state = { id: known, on: false };
    transport.handler = (f) => {
      const params = f.params as { ledgerId?: string };
      const st = () => ({ ...status, ledgerId: state.id, enabled: state.on });
      switch (f.method) {
        case "ledgerStatus":
          transport.ok(f, state.id === null ? null : st());
          break;
        case "ledgerEnable":
          if (params.ledgerId !== undefined && params.ledgerId !== state.id && state.id !== null)
            transport.fail(f, "not-found");
          else {
            const created = (params.ledgerId ?? state.id) === null;
            state.id = params.ledgerId ?? state.id ?? "01JFQ0A1B2C3D4E5F6G7H8J9KM";
            state.on = true;
            transport.ok(f, { status: st(), created, appended: created ? 1 : 0 });
          }
          break;
        case "ledgerBackfill":
          transport.ok(f, { status: st(), created: false, appended: 0 });
          break;
        case "ledgerDisable":
          state.on = false;
          transport.ok(f, null);
          break;
        case "readLedger":
          transport.ok(f, { ledgerId: params.ledgerId ?? state.id, text: "" });
          break;
        default:
          transport.ok(f, null);
      }
    };
    return state;
  }

  const withLedger = (memory?: LedgerMemory) => {
    const transport = new FakeTransport();
    const link = new SidecarLink(transport);
    const hello = makeHello();
    const backend = new SidecarBackend(
      link,
      1,
      { ...hello, capabilities: { ...hello.capabilities, ledger: true, ledgerRead: true } },
      memory ? { ledgerMemory: memory } : {},
    );
    return { transport, backend };
  };

  it("turns appending on, off and on again, continuing the same ledger", async () => {
    const { transport, backend } = withLedger();
    ledgerSidecar(transport, null);
    const on = await backend.setLedgerEnabled(true);
    expect(on.enabled).toBe(true);
    expect(await backend.setLedgerEnabled(true)).toEqual(on);
    const off = await backend.setLedgerEnabled(false);
    expect(off).toMatchObject({ enabled: false, ledgerId: on.ledgerId });
    const again = await backend.setLedgerEnabled(true);
    expect(again).toMatchObject({ enabled: true, ledgerId: on.ledgerId });
    expect(transport.sent.map((f) => f.method)).toEqual([
      "ledgerStatus",
      "ledgerEnable",
      "ledgerStatus",
      "ledgerStatus",
      "ledgerStatus",
      "ledgerDisable",
      "ledgerStatus",
      "ledgerStatus",
      "ledgerEnable",
      "ledgerBackfill",
      "ledgerStatus",
    ]);
    expect(transport.sent[1]!.params).toEqual({});
    expect(transport.sent[8]!.params).toEqual({ ledgerId: on.ledgerId });
  });

  it("remembers the ledger on the device and names it again after a restart", async () => {
    let memo: LedgerMemo | null = null;
    const memory: LedgerMemory = {
      load: () => memo,
      save: (m) => {
        memo = m;
      },
    };
    const first = withLedger(memory);
    ledgerSidecar(first.transport, null);
    const on = await first.backend.setLedgerEnabled(true);
    expect(memo).toEqual({ ledgerId: on.ledgerId, enabled: true });

    // A new sidecar session knows no ledger: the first call names the remembered one.
    const second = withLedger(memory);
    const state = ledgerSidecar(second.transport, null);
    await second.backend.list();
    expect(second.transport.sent.map((f) => [f.method, f.params])).toEqual([
      ["ledgerStatus", {}],
      ["ledgerEnable", { ledgerId: on.ledgerId }],
      ["list", {}],
    ]);
    expect(state.on).toBe(true);
    await second.backend.setLedgerEnabled(false);
    expect(memo).toEqual({ ledgerId: on.ledgerId, enabled: false });

    // Remembered as off: nothing is named, but the status still has the ledger id.
    const third = withLedger(memory);
    ledgerSidecar(third.transport, null);
    expect(await third.backend.ledgerStatus()).toMatchObject({
      enabled: false,
      ledgerId: on.ledgerId,
    });
    expect((await third.backend.readLedger()).ledgerId).toBe(on.ledgerId);
    expect(third.transport.sent.map((f) => f.method)).toEqual([
      "ledgerStatus",
      "readLedger",
      "readLedger",
    ]);
  });

  it("starts a new ledger when the remembered one is gone", async () => {
    const memo = { ledgerId: "01JFQ0A1B2C3D4E5F6G7H8J9KM", enabled: false };
    const { transport, backend } = withLedger({ load: () => memo, save: () => undefined });
    // The new sidecar session has no ledger, and the remembered file is gone.
    transport.handler = (f) => {
      if (f.method === "ledgerEnable" && (f.params as { ledgerId?: string }).ledgerId !== undefined)
        transport.fail(f, "not-found");
      else if (f.method === "ledgerEnable")
        transport.ok(f, { status: { ...status, enabled: true }, created: true, appended: 1 });
      else if (f.method === "ledgerStatus") transport.ok(f, null);
      else transport.ok(f, { ledgerId: memo.ledgerId, text: "" });
    };
    await backend.setLedgerEnabled(true);
    const enables = transport.sent.filter((f) => f.method === "ledgerEnable");
    expect(enables.map((f) => f.params)).toEqual([{ ledgerId: memo.ledgerId }, {}]);
    expect(transport.sent.some((f) => f.method === "ledgerBackfill")).toBe(false);
  });

  it("continues a ledger remembered as on without a catch-up, even when resuming it failed at start", async () => {
    const memo = { ledgerId: "01JFQ0A1B2C3D4E5F6G7H8J9KM", enabled: true };
    const { transport, backend } = withLedger({ load: () => memo, save: () => undefined });
    let enables = 0;
    transport.handler = (f) => {
      if (f.method === "ledgerStatus")
        transport.ok(f, { ...status, ledgerId: memo.ledgerId, enabled: false });
      else if (f.method === "ledgerEnable") {
        if (enables++ === 0) transport.fail(f, "unavailable");
        else
          transport.ok(f, {
            status: { ...status, ledgerId: memo.ledgerId, enabled: true },
            created: false,
            appended: 0,
          });
      } else transport.ok(f, null);
    };
    await backend.setLedgerEnabled(true);
    // The start-up resume failed, the explicit turn-on continued the ledger: nothing is backfilled, so what
    // changed on disk while the app was closed is not recorded as if it had been saved.
    expect(transport.sent.filter((f) => f.method === "ledgerEnable")).toHaveLength(2);
    expect(transport.sent.some((f) => f.method === "ledgerBackfill")).toBe(false);
  });

  it("an older sidecar without ledgerRead: readLedger is unsupported and nothing is sent", async () => {
    const { transport, backend } = setup();
    const err = await backend.readLedger().catch((e: unknown) => e);
    expect(isStorageError(err, "unsupported")).toBe(true);
    expect(transport.sent).toEqual([]);
  });
});
