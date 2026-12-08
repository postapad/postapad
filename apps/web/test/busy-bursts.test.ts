import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { MemoryBackend, StorageError, createNoteText, ulid, type NoteRecord } from "@postapad/core";
import {
  SidecarBackend,
  SidecarLink,
  makeHelloForTests,
  type RequestFrame,
  type RpcTransport,
} from "./sidecar-fake";
import { loadInventory } from "../src/attachments/inventory";
import { getText, resetNotesForTests, startNotes, visibleNotes } from "../src/notes/store";
import { resetSettingsStoreForTests } from "../src/settings/store";
import { getRollup, openView, resetViewsForTests, scanRetry } from "../src/views/store";
import "../src/views/ViewsPane"; // registers the built-in views

const LIMIT = 256;
const COUNT = 600;

/**
 * A real sidecar client on a transport that serves a memory store and, like the sidecar, answers "busy" for
 * a request that arrives while `LIMIT` are in flight.
 */
function limitedBackend(mem: MemoryBackend): { backend: SidecarBackend; busy: () => number } {
  let inFlight = 0;
  let busy = 0;
  const serve = async (f: RequestFrame): Promise<unknown> => {
    const p = f.params as {
      in?: "notes" | "trash";
      id: string;
      ids: string[];
      noteId: string;
      includeTrashed?: boolean;
      name: "labels.json";
    };
    switch (f.method) {
      case "list":
        return mem.list(p.in === undefined ? undefined : { in: p.in });
      case "read":
        return mem.read(p.id);
      case "readMany":
        return mem.readMany(p.ids);
      case "listBlobs":
        return mem.listBlobs(p.noteId, { includeTrashed: Boolean(p.includeTrashed) });
      case "listGroups":
        return mem.listGroups();
      case "readVaultFile":
        return mem.readVaultFile(p.name);
      default:
        throw new StorageError("unsupported", f.method);
    }
  };
  let listener: ((frame: never) => void) | null = null;
  const transport: RpcTransport = {
    onFrame: (l) => {
      listener = l;
      return () => (listener = null);
    },
    send: (f) => {
      const reply = (frame: object): void =>
        listener?.({ t: "res", id: f.id, conn: f.conn, ...frame } as never);
      if (inFlight >= LIMIT) {
        busy++;
        queueMicrotask(() =>
          reply({ ok: false, error: { code: "unavailable", message: "busy", detail: "busy" } }),
        );
        return;
      }
      inFlight++;
      void serve(f).then(
        async (result) => {
          await new Promise((r) => setTimeout(r, 1));
          inFlight--;
          reply({ ok: true, result });
        },
        (e: unknown) => {
          inFlight--;
          const code = e instanceof StorageError ? e.code : "internal";
          reply({ ok: false, error: { code, message: String(e) } });
        },
      );
    },
  };
  const hello = makeHelloForTests({ maxInFlightPerConn: LIMIT });
  const backend = new SidecarBackend(new SidecarLink(transport), 1, hello, {
    gate: { sleep: () => Promise.resolve() },
  });
  return { backend, busy: () => busy };
}

async function fill(mem: MemoryBackend, n: number): Promise<string[]> {
  const ids: string[] = [];
  for (let i = 0; i < n; i++) {
    const id = ulid();
    await mem.create(
      createNoteText(
        { id, created: "2026-01-01T00:00:00Z", updated: "2026-01-01T00:00:00Z" },
        `# n${i}\n- [ ] task ${i}\n`,
      ),
    );
    ids.push(id);
  }
  return ids;
}

beforeEach(() => {
  resetSettingsStoreForTests();
});
afterEach(async () => {
  resetViewsForTests();
  await resetNotesForTests();
});

describe("storage that refuses more than 256 requests in flight", () => {
  it("lists every note, reads every checkbox in the views and every board preview", async () => {
    const mem = new MemoryBackend();
    const ids = await fill(mem, COUNT);
    const { backend, busy } = limitedBackend(mem);
    await startNotes(backend);
    expect(visibleNotes()).toHaveLength(COUNT);

    // Views: one scan per note.
    openView("checkboxes");
    await expect.poll(() => getRollup().notes.length, { timeout: 15_000 }).toBe(COUNT);
    expect(getRollup().failed).toBe(0);
    expect(getRollup().notes.every((n) => n.scan.checks.length === 1)).toBe(true);

    // Board previews: one getText per card, all at once.
    const texts = await Promise.all(ids.map((id) => getText(id)));
    expect(texts.every((r) => r.text.length > 0)).toBe(true);
    expect(busy()).toBe(0);
  }, 30_000);

  it("reads the attachment inventory of every note", async () => {
    const mem = new MemoryBackend();
    const ids = await fill(mem, COUNT);
    const { backend, busy } = limitedBackend(mem);
    const rows = await loadInventory(
      backend,
      ids.map((id) => ({ id, title: id, trashed: false })),
    );
    expect(rows).toEqual([]);
    expect(busy()).toBe(0);
  }, 30_000);

  it("keeps a note that failed to read pending, retries it and reports it when it keeps failing", async () => {
    const mem = new MemoryBackend();
    const ids = await fill(mem, 3);
    let fails = 2;
    const flaky = new (class extends MemoryBackend {})();
    for (const id of ids) {
      const rec: NoteRecord = await mem.read(id);
      await flaky.create(rec.text);
    }
    const flakyIds = (await flaky.list()).map((s) => s.id);
    const target = flakyIds[0]!;
    const real = flaky.read.bind(flaky);
    let denyAll = false;
    flaky.read = async (id: string) => {
      if (id === target && (fails-- > 0 || denyAll))
        throw new StorageError("unavailable", "storage engine is busy");
      return real(id);
    };
    scanRetry.delays = [1, 1, 1];
    await startNotes(flaky);
    openView("checkboxes");
    await expect.poll(() => getRollup().notes.length).toBe(3); // recovered after two failures
    expect(getRollup().failed).toBe(0);

    // Now it never works: the note is reported, the others stay.
    resetViewsForTests();
    denyAll = true;
    openView("labels");
    await expect.poll(() => getRollup().failed).toBe(1);
    expect(getRollup().notes).toHaveLength(2);
  });
});
