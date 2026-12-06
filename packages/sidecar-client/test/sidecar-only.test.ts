// Sidecar-only tests against the real binary (docs/desktop/SIDECAR-PROTOCOL.md section 13.2): event order and
// origin across two connections, external edits, a kill during createMany and an oversize frame.
import { mkdtemp, readdir, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import type { StorageEvent } from "@postapad/core";
import type { SidecarFrame } from "../src/index";
import { locateBinary, openConnection, startSidecar, stopSidecar } from "./harness";

const { path: bin, tried } = locateBinary();
const CROCKFORD = "0123456789ABCDEFGHJKMNPQRSTVWXYZ";

function newId(): string {
  let id = "01";
  for (let i = 0; i < 24; i++) id += CROCKFORD[Math.floor(Math.random() * 32)]!;
  return id;
}

function noteText(id: string, body: string): string {
  return `---\nid: ${id}\ncreated: 2026-12-05T10:00:00+09:00\nupdated: 2026-12-05T10:00:00+09:00\npostapad: 1\n---\n${body}`;
}

const dirs: string[] = [];
afterEach(async () => {
  for (const d of dirs.splice(0))
    await rm(d, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
});
async function tempVault(): Promise<string> {
  const d = await mkdtemp(join(tmpdir(), "postapad-only-"));
  dirs.push(d);
  return d;
}

const suite = bin === null ? describe.skip : describe;
suite(`sidecar-only behaviour${bin === null ? ` (skipped: no binary at ${tried})` : ""}`, () => {
  const binary = bin ?? "";

  it("delivers events before the response, local only on the causing connection", async () => {
    const proc = await startSidecar(binary, await tempVault(), true);
    try {
      const a = await openConnection(proc);
      const b = await openConnection(proc);
      const seenA: StorageEvent[] = [];
      const seenB: StorageEvent[] = [];
      a.watch((e) => seenA.push(e));
      b.watch((e) => seenB.push(e));
      const id = newId();
      await a.create(noteText(id, "one\n"));
      // The events were dispatched before the response settled the promise.
      const created = (e: StorageEvent[]) =>
        e.flatMap((x) => (x.kind === "note" ? [`${x.change}:${x.origin}`] : []));
      expect(created(seenA)).toEqual(["created:local"]);
      expect(created(seenB)).toEqual(["created:external"]);
    } finally {
      expect(await stopSidecar(proc)).toBe(0);
    }
  });

  it("reports an edit made by another program as external, and not the app's own writes", async () => {
    const dir = await tempVault();
    const proc = await startSidecar(binary, dir, true);
    try {
      const a = await openConnection(proc);
      const seen: StorageEvent[] = [];
      const other = newId();
      const arrived = new Promise<void>((resolve) => {
        a.watch((e) => {
          seen.push(e);
          if (e.kind === "note" && e.id === other) resolve();
        });
      });
      const own = newId();
      await a.create(noteText(own, "mine\n"));
      await writeFile(join(dir, "Other.md"), noteText(other, "theirs\n"), "utf8");
      // The watcher reports it; the test waits for the event itself, not for a time.
      await arrived;
      const list = await a.list();
      const notes = seen.flatMap((e) =>
        e.kind === "note" ? [`${e.change}:${e.id}:${e.origin}`] : [],
      );
      expect(list.map((n) => n.id).sort()).toEqual([own, other].sort());
      expect(notes).toContain(`created:${own}:local`);
      expect(notes.filter((n) => n.includes(own))).toEqual([`created:${own}:local`]);
      expect(notes).toContain(`created:${other}:external`);
    } finally {
      await stopSidecar(proc);
    }
  });

  it("a kill during createMany leaves every created file complete", async () => {
    const dir = await tempVault();
    const proc = await startSidecar(binary, dir, true);
    const sent = new Map<string, string>();
    const items = Array.from({ length: 400 }, (_, i) => {
      const id = newId();
      const text = noteText(id, `note ${String(i)}\n${"x".repeat(2000)}\n`);
      sent.set(id, text);
      return { text };
    });
    const a = await openConnection(proc);
    const firstProgress = new Promise<void>((resolve) => {
      const off = proc.transport.onFrame((f) => {
        if (f.t === "progress") {
          off();
          resolve();
        }
      });
    });
    const many = a.createMany(items, { chunkSize: 1 }).then(
      () => "done",
      () => "failed",
    );
    await firstProgress;
    proc.transport.child.kill();
    await proc.transport.exited;
    await many;
    proc.link.dispose();

    const next = await startSidecar(binary, dir, false);
    try {
      const b = await openConnection(next);
      const stored = await b.list();
      expect(stored.length).toBeGreaterThan(0);
      for (const s of stored) {
        expect((await b.read(s.id)).text).toBe(sent.get(s.id));
      }
      const files = (await readdir(dir)).filter((f) => f.endsWith(".md"));
      expect(files.length).toBe(stored.length);
      for (const f of files) {
        const text = await readFile(join(dir, f), "utf8");
        expect([...sent.values()]).toContain(text);
      }
    } finally {
      await stopSidecar(next);
    }
  }, 60_000);

  it("answers an oversize frame with too-large and keeps running", async () => {
    const proc = await startSidecar(binary, await tempVault(), true);
    try {
      const frames: SidecarFrame[] = [];
      proc.transport.onFrame((f) => {
        if (f.t !== "link") frames.push(f);
      });
      const limit = proc.hello.limits.maxFrameBytes;
      const head = '{"id":900,"conn":0,"method":"$ping","params":{"pad":"';
      proc.transport.writeRaw(head + "a".repeat(limit) + '"}}\n');
      await proc.link.hostRequest("$ping", {});
      const rejected = frames.find((f) => f.t === "res" && f.id === 900);
      expect(rejected).toMatchObject({ ok: false, error: { code: "too-large" } });
      const bad = frames.length;
      proc.transport.writeRaw("{not json\n");
      await proc.link.hostRequest("$ping", {});
      expect(
        frames.slice(bad).some((f) => f.t === "res" && !f.ok && f.error.code === "bad-frame"),
      ).toBe(true);
    } finally {
      expect(await stopSidecar(proc)).toBe(0);
    }
  }, 60_000);
});
