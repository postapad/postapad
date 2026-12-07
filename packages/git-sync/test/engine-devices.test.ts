// Two simulated devices, crashes in the middle of an apply, and the other behaviours the fixtures do not cover.
import { describe, expect, it } from "vitest";
import { MemoryBackend, StorageError, createNoteText, type StorageBackend } from "@postapad/core";
import { diff3Merge } from "../src/index";
import { FakeGitHub } from "./support/fake-github";
import { makeDevice, ulidOf, type Device } from "./support/device";

const CREATED = "2026-12-01T09:00:00+09:00";
const idA = ulidOf(9001);
const idB = ulidOf(9002);
const idC = ulidOf(9003);

const note = (id: string, body: string): string =>
  createNoteText({ id: id as never, created: CREATED, updated: CREATED }, body);

async function texts(storage: StorageBackend): Promise<string[]> {
  const out: string[] = [];
  for (const where of ["notes", "trash"] as const) {
    for (const s of await storage.list({ in: where })) {
      out.push(`${where}|${s.group}|${(await storage.read(s.id)).text}`);
    }
  }
  return out.sort();
}

function pair(): { fake: FakeGitHub; a: Device; b: Device } {
  const fake = new FakeGitHub();
  const a = makeDevice({ fake, label: "a", idStart: 100 });
  const b = makeDevice({ fake, label: "b", idStart: 200 });
  return { fake, a, b };
}

/** Wraps a backend so a hook can throw before a call. */
function flaky(inner: MemoryBackend, hook: (method: string) => void): StorageBackend {
  return new Proxy(inner, {
    get(target, prop) {
      const v = (target as unknown as Record<string | symbol, unknown>)[prop];
      if (typeof v !== "function") return v;
      return (...args: unknown[]) => {
        hook(String(prop));
        return (v as (...a: unknown[]) => unknown).apply(target, args);
      };
    },
  });
}

describe("diff3Merge", () => {
  it("merges changes on different lines and keeps line endings", () => {
    const base = "a\r\nb\r\nc\r\nd\r\n";
    expect(
      diff3Merge({ base, local: "A\r\nb\r\nc\r\nd\r\n", remote: "a\r\nb\r\nc\r\nD\r\n" }),
    ).toBe("A\r\nb\r\nc\r\nD\r\n");
  });
  it("merges the same change made on both sides", () => {
    expect(diff3Merge({ base: "a\nb\n", local: "a\nX\n", remote: "a\nX\n" })).toBe("a\nX\n");
  });
  it("reports overlapping changes and same-point insertions", () => {
    expect(diff3Merge({ base: "a\nb\n", local: "a\nX\n", remote: "a\nY\n" })).toBeNull();
    expect(diff3Merge({ base: "a\nb\n", local: "a\nX\nb\n", remote: "a\nY\nb\n" })).toBeNull();
  });
  it("merges insertions at different points and no trailing newline", () => {
    expect(diff3Merge({ base: "a\nb", local: "z\na\nb", remote: "a\nb\nq" })).toBe("z\na\nb\nq");
  });
});

describe("two devices", () => {
  it("converge: create, pull, edit on both sides, merge", async () => {
    const { fake, a, b } = pair();
    await a.storage.create(note(idA, "# One\n\nl1\nl2\nl3\nl4\n"), { group: "work" });
    await a.storage.create(note(idB, "# Two\n"));
    expect((await a.engine.sync()).outcome).toBe("synced");
    const first = await b.engine.sync();
    expect(first.outcome).toBe("synced");
    expect(await texts(b.storage)).toEqual(await texts(a.storage));

    const ra = (await a.storage.list()).find((s) => s.id === idA)!;
    const rb = (await b.storage.list()).find((s) => s.id === idA)!;
    await a.storage.write(idA, note(idA, "# One\n\nL1\nl2\nl3\nl4\n"), { expectedRev: ra.rev });
    await b.storage.write(idA, note(idA, "# One\n\nl1\nl2\nl3\nL4\n"), { expectedRev: rb.rev });
    expect((await a.engine.sync()).outcome).toBe("synced");
    const merged = await b.engine.sync();
    expect(merged.items.map((i) => i.kind)).toEqual(["merged"]);
    // The pre-merge text is kept as a local revision.
    expect((await b.storage.listRevisions(idA)).revisions.length).toBeGreaterThan(0);
    expect((await a.engine.sync()).outcome).toBe("synced");
    expect(await texts(a.storage)).toEqual(await texts(b.storage));
    expect((await texts(a.storage)).join()).toContain("L1\nl2\nl3\nL4");
    const head = fake.head();
    expect((await a.engine.sync()).outcome).toBe("up-to-date");
    expect((await b.engine.sync()).outcome).toBe("up-to-date");
    expect(fake.head()).toBe(head);
  });

  it("an overlapping edit keeps the remote at the id and the local text as a Conflict copy on both devices", async () => {
    const { a, b } = pair();
    await a.storage.create(note(idA, "# Shop\n\nmilk\n"));
    await a.engine.sync();
    await b.engine.sync();
    const ra = (await a.storage.list())[0]!;
    const rb = (await b.storage.list())[0]!;
    await a.storage.write(idA, note(idA, "# Shop\n\noat milk\n"), { expectedRev: ra.rev });
    await b.storage.write(idA, note(idA, "# Shop\n\nmilk and eggs\n"), { expectedRev: rb.rev });
    await a.engine.sync();
    const r = await b.engine.sync();
    expect(r.items.map((i) => i.kind)).toEqual(["conflict-copy"]);
    // The pair (copy id to original id) is kept in the sync state, so the link survives a renamed title.
    const item = r.items[0]!;
    expect(b.store.current?.conflicts).toEqual({ [item.newNoteId!]: item.noteId });
    await a.engine.sync();
    const ta = await texts(a.storage);
    expect(ta).toEqual(await texts(b.storage));
    expect(ta).toHaveLength(2);
    expect(ta.join("\n")).toContain('title: "Conflict: Shop"');
    expect(ta.join("\n")).not.toContain("<<<<<<<");
    expect((await b.storage.read(idA)).text).toContain("oat milk");
  });

  it("a trash on one device is a trash on the other, never a purge", async () => {
    const { a, b } = pair();
    await a.storage.create(note(idA, "# Keep\n"));
    await a.engine.sync();
    await b.engine.sync();
    await a.storage.trash(idA);
    await a.engine.sync();
    await b.engine.sync();
    expect((await b.storage.list({ in: "trash" })).map((s) => s.id)).toEqual([idA]);
    expect(await b.storage.list()).toHaveLength(0);
    await b.storage.restore(idA);
    await b.engine.sync();
    await a.engine.sync();
    expect((await a.storage.list()).map((s) => s.id)).toEqual([idA]);
  });

  it("a purge on one device removes the file; the other device keeps a live note (pushes it again)", async () => {
    const { a, b } = pair();
    await a.storage.create(note(idA, "# Gone\n"));
    await a.engine.sync();
    await b.engine.sync();
    await a.storage.trash(idA);
    await a.storage.purge(idA);
    await a.engine.sync();
    const r = await b.engine.sync();
    expect(r.items.map((i) => i.kind)).toEqual(["purge-skipped-live"]);
    expect(await b.storage.list()).toHaveLength(1);
  });

  it("two attachments, a move and a rename of the group converge", async () => {
    const { a, b } = pair();
    await a.storage.create(note(idA, "# P\n"), { group: "x" });
    await a.storage.putBlob(idA, "pic.png", new Uint8Array([1, 2, 3]), { type: "image/png" });
    await a.engine.sync();
    await b.engine.sync();
    expect(Array.from(await b.storage.getBlob(idA, "pic.png"))).toEqual([1, 2, 3]);
    await b.storage.move(idA, "y");
    await b.storage.trashBlob(idA, "pic.png");
    await b.engine.sync();
    await a.engine.sync();
    expect((await a.storage.list())[0]!.group).toBe("y");
    expect((await a.storage.listBlobs(idA, { includeTrashed: true }))[0]!.trashedAt).not.toBeNull();
    expect((await a.engine.sync()).outcome).toBe("up-to-date");
    expect((await b.engine.sync()).outcome).toBe("up-to-date");
  });
});

describe("resumable apply", () => {
  it("a crash in the middle of a pull keeps the base; the next sync converges and no note is lost", async () => {
    const fake = new FakeGitHub();
    const a = makeDevice({ fake, label: "a", idStart: 100 });
    for (const [id, t] of [
      [idA, "one"],
      [idB, "two"],
      [idC, "three"],
    ] as const) {
      await a.storage.create(note(id, `# ${t}\n`));
    }
    await a.engine.sync();
    const inner = new MemoryBackend();
    let creates = 0;
    const crashing = flaky(inner, (m) => {
      if (m === "create" && ++creates === 2) throw new Error("device lost power");
    });
    const b1 = makeDevice({ fake, storage: crashing, label: "b", idStart: 200 });
    const failed = await b1.engine.sync();
    expect(failed.outcome).toBe("failed");
    expect(b1.store.current!.base).toBeNull();
    expect((await inner.list()).length).toBe(1);
    const ok = await makeDevice({ fake, storage: inner, label: "b", idStart: 200 }).engine.sync();
    expect(ok.outcome).toBe("synced");
    expect(await texts(inner)).toEqual(await texts(a.storage));
  });

  it("a crash after a merge write but before the push re-runs to the same result", async () => {
    const { fake, a, b } = pair();
    await a.storage.create(note(idA, "# One\n\nl1\nl2\nl3\nl4\n"));
    await a.engine.sync();
    await b.engine.sync();
    const ra = (await a.storage.list())[0]!;
    const rb = (await b.storage.list())[0]!;
    await a.storage.write(idA, note(idA, "# One\n\nL1\nl2\nl3\nl4\n"), { expectedRev: ra.rev });
    await b.storage.write(idA, note(idA, "# One\n\nl1\nl2\nl3\nL4\n"), { expectedRev: rb.rev });
    await a.engine.sync();
    fake.faults.push({ match: "POST /git/trees", status: 500, times: 10 });
    const failed = await b.engine.sync();
    expect(failed.outcome).toBe("failed");
    fake.faults.length = 0;
    const baseBefore = b.store.current!.base!.commit;
    expect(b.store.current!.base!.commit).toBe(baseBefore);
    const ok = await b.engine.sync();
    expect(ok.outcome).toBe("synced");
    await a.engine.sync();
    expect(await texts(a.storage)).toEqual(await texts(b.storage));
    expect((await texts(a.storage)).join()).toContain("L1\nl2\nl3\nL4");
  });

  it("an apply conflict skips the note, reports apply-retry and does not advance the base", async () => {
    const fake = new FakeGitHub();
    const a = makeDevice({ fake, label: "a", idStart: 100 });
    await a.storage.create(note(idA, "# One\n"));
    await a.storage.create(note(idB, "# Two\n"));
    await a.engine.sync();
    const inner = new MemoryBackend();
    const b0 = makeDevice({ fake, storage: inner, label: "b", idStart: 200 });
    await b0.engine.sync();
    const ra = (await a.storage.list()).find((s) => s.id === idA)!;
    const rb = (await a.storage.list()).find((s) => s.id === idB)!;
    await a.storage.write(idA, note(idA, "# One\n\nedited\n"), { expectedRev: ra.rev });
    await a.storage.write(idB, note(idB, "# Two\n\nedited\n"), { expectedRev: rb.rev });
    await a.engine.sync();
    const baseBefore = b0.store.current!.base!.commit;
    const racing = flaky(inner, (m) => {
      if (m === "write") throw new StorageError("conflict", "an editor save landed", "x");
    });
    const b1 = makeDevice({ fake, storage: racing, label: "b", idStart: 200 });
    // Same sync state as b0.
    await b1.store.save(b0.store.current!);
    const r = await b1.engine.sync();
    expect(r.items.filter((i) => i.kind === "apply-retry")).toHaveLength(2);
    expect(b1.store.current!.base!.commit).toBe(baseBefore);
    expect(b1.store.current!.lastSync!.outcome).toBe("conflicts");
    // Next sync (no race) applies both.
    const b2 = makeDevice({ fake, storage: inner, label: "b", idStart: 200 });
    await b2.store.save(b1.store.current!);
    const ok = await b2.engine.sync();
    expect(ok.items.some((i) => i.kind === "apply-retry")).toBe(false);
    expect(await texts(inner)).toEqual(await texts(a.storage));
  });
});

describe("notes edited in another window", () => {
  /** Devices a and b share notes One (idA) and Two (idB); b can hold notes through `held`. */
  async function setup() {
    const fake = new FakeGitHub();
    const a = makeDevice({ fake, label: "a", idStart: 100 });
    await a.storage.create(note(idA, "# One\n\nl1\nl2\nl3\n"));
    await a.storage.create(note(idB, "# Two\n\nm1\nm2\nm3\n"));
    await a.engine.sync();
    const held = new Set<string>();
    const inner = new MemoryBackend();
    const b = makeDevice({
      fake,
      storage: inner,
      label: "b",
      idStart: 200,
      heldNoteIds: () => Promise.resolve(new Set(held)),
    });
    await b.engine.sync();
    const edit = async (d: Device, id: string, body: string): Promise<void> => {
      const r = (await d.storage.list()).find((x) => x.id === id)!;
      await d.storage.write(id, note(id, body), { expectedRev: r.rev });
    };
    const body = async (d: Device, id: string): Promise<string> => (await d.storage.read(id)).text;
    const titles = async (d: Device): Promise<string[]> =>
      (await d.storage.list()).map((x) => x.title ?? "").sort();
    return { fake, a, b, held, edit, body, titles };
  }

  it("holds a remote change back, applies the other notes, and applies it once the lock is free", async () => {
    const { a, b, held, edit, body, titles } = await setup();
    await edit(a, idA, "# One\n\nremote\nl2\nl3\n");
    await edit(a, idB, "# Two\n\nm1\nm2\nremote\n");
    await a.engine.sync();
    held.add(idA);
    const r = await b.engine.sync();
    expect(r.items.map((i) => i.kind)).toEqual(["apply-held"]);
    expect(await body(b, idA)).not.toContain("remote");
    expect(await body(b, idB)).toContain("remote");
    // The base moved on for the rest of the vault.
    expect(b.store.current!.base!.commit).toBe(r.head);
    expect(b.store.current!.base!.held).toEqual([idA]);
    expect(b.store.current!.lastSync!.outcome).toBe("ok");
    // Still held: reported again, no copy, other notes keep merging against the current base.
    await edit(a, idB, "# Two\n\nm1\nm2\nremote2\n");
    await a.engine.sync();
    const again = await b.engine.sync();
    expect(again.items.map((i) => i.kind)).toEqual(["apply-held"]);
    expect(await body(b, idB)).toContain("remote2");
    held.clear();
    const ok = await b.engine.sync();
    expect(ok.items).toEqual([]);
    expect(await body(b, idA)).toContain("remote");
    expect(b.store.current!.base!.held).toBeUndefined();
    expect(await titles(b)).toEqual(["One", "Two"]);
    expect(await texts(a.storage)).toEqual(await texts(b.storage));
  });

  it("makes no conflict copy while a note changed on both sides is held, and exactly one after", async () => {
    const { a, b, held, edit, body, titles } = await setup();
    await edit(a, idA, "# One\n\nREMOTE\nl2\nl3\n");
    await a.engine.sync();
    await edit(b, idA, "# One\n\nLOCAL\nl2\nl3\n");
    held.add(idA);
    for (let i = 0; i < 2; i++) {
      const r = await b.engine.sync();
      expect(r.items.map((x) => x.kind)).toEqual(["apply-held"]);
      expect(await titles(b)).toEqual(["One", "Two"]);
      expect(await body(b, idA)).toContain("LOCAL");
    }
    held.clear();
    const ok = await b.engine.sync();
    expect(ok.items.filter((i) => i.kind === "conflict-copy")).toHaveLength(1);
    expect(await titles(b)).toEqual(["Conflict: One", "One", "Two"]);
    expect(await body(b, idA)).toContain("REMOTE");
    const more = await b.engine.sync();
    expect(more.items.filter((i) => i.kind === "conflict-copy")).toHaveLength(0);
    expect(await titles(b)).toEqual(["Conflict: One", "One", "Two"]);
  });

  it("does not push a held note's local edit until the lock is free", async () => {
    const { fake, b, held, edit } = await setup();
    await edit(b, idA, "# One\n\nlocal only\nl2\nl3\n");
    held.add(idA);
    const r = await b.engine.sync();
    expect(r.items).toEqual([]);
    expect(Object.values(fake.files()).join()).not.toContain("local only");
    held.clear();
    await b.engine.sync();
    expect(Object.values(fake.files()).join()).toContain("local only");
  });

  it("keeps a held note's base apart from a note that takes its old path", async () => {
    const { a, b, held, titles } = await setup();
    const ra = (await a.storage.list()).find((x) => x.id === idA)!;
    await a.storage.write(idA, note(idA, "# Uno\n\nl1\n"), { expectedRev: ra.rev });
    await a.storage.create(note(idC, "# One\n\nnew note\n"));
    await a.engine.sync();
    held.add(idA);
    const r = await b.engine.sync();
    expect(r.items.map((i) => i.kind)).toEqual(["apply-held"]);
    held.clear();
    const ok = await b.engine.sync();
    expect(ok.items).toEqual([]);
    expect(await titles(b)).toEqual(await titles(a));
    expect(await texts(a.storage)).toEqual(await texts(b.storage));
  });

  it("applies a remote trash of a note that was held, once it is free", async () => {
    const { a, b, held, titles } = await setup();
    await a.storage.trash(idA);
    await a.engine.sync();
    held.add(idA);
    const r = await b.engine.sync();
    expect(r.items.map((i) => i.kind)).toEqual(["apply-held"]);
    expect(await titles(b)).toEqual(["One", "Two"]);
    held.clear();
    await b.engine.sync();
    expect(await titles(b)).toEqual(["Two"]);
    expect(await texts(a.storage)).toEqual(await texts(b.storage));
  });

  it("never reverts a remote edit when the base index is lost while a note is held", async () => {
    const { fake, a, b, held, edit } = await setup();
    await edit(a, idA, "# One\n\nREMOTE\nl2\nl3\n");
    await a.engine.sync();
    held.add(idA);
    await b.engine.sync();
    held.clear();
    // A device with the same state and storage but no base index.
    const b2 = makeDevice({ fake, storage: b.storage, label: "b", idStart: 300 });
    await b2.store.save(b.store.current!);
    expect(b2.store.current!.base!.held).toEqual([idA]);
    await b2.engine.sync();
    expect(Object.values(fake.files()).join()).toContain("REMOTE");
    await a.engine.sync();
    expect((await texts(a.storage)).join()).toContain("REMOTE");
    expect((await texts(b2.storage)).join()).toContain("REMOTE");
  });
});

describe("misc", () => {
  it("pendingChanges counts local changes without any request", async () => {
    const { fake, a } = pair();
    expect((await a.engine.pendingChanges()).pending).toBe(0);
    await a.storage.create(note(idA, "# One\n"));
    expect((await a.engine.pendingChanges()).pending).toBe(1);
    await a.engine.sync();
    const requests = fake.requests.length;
    const p = await a.engine.pendingChanges();
    expect(p.pending).toBe(0);
    expect(p.base).not.toBeNull();
    const r = (await a.storage.list())[0]!;
    await a.storage.write(idA, note(idA, "# One\n\nmore\n"), { expectedRev: r.rev });
    expect((await a.engine.pendingChanges()).pending).toBe(1);
    expect(fake.requests.length).toBe(requests);
  });

  it("a cancelled sync stops and keeps the base", async () => {
    const { a } = pair();
    await a.storage.create(note(idA, "# One\n"));
    const r = await a.engine.sync({ isCancelled: () => true });
    expect(r.outcome).toBe("cancelled");
    expect(a.store.current!.base).toBeNull();
  });

  it("push-only mode never changes the local vault", async () => {
    const fake = new FakeGitHub();
    const a = makeDevice({ fake, label: "a" });
    await a.storage.create(note(idA, "# One\n"));
    await a.engine.sync();
    const inner = new MemoryBackend();
    const b = makeDevice({ fake, storage: inner, label: "b", mode: "push-only" });
    await b.engine.sync();
    expect(await inner.list()).toHaveLength(0);
    expect(Object.keys(fake.files())).toHaveLength(3); // the remote note, vault.json and .gitignore stay
  });
});

describe("refused requests", () => {
  it("a request the app fence refuses is not retried", async () => {
    const { GitHubTransport } = await import("../src/index");
    let calls = 0;
    const transport = new GitHubTransport({
      repo: { owner: "alice", name: "notes", branch: "main" },
      auth: {
        id: "pat",
        status: () => Promise.reject(new Error("unused")),
        getToken: () => Promise.resolve("ghp_x"),
        signOut: () => Promise.resolve(),
      },
      fetch: () => {
        calls++;
        const e = new Error("refused");
        e.name = "GithubFenceError";
        return Promise.reject(e);
      },
      sleep: () => Promise.resolve(),
      startTimeout: () => ({
        expired: new Promise<void>(() => undefined),
        cancel: () => undefined,
      }),
    });
    await expect(transport.getRepo()).rejects.toMatchObject({ code: "blocked" });
    expect(calls).toBe(1);
  });
});

describe("review fixes", () => {
  it("a labels conflict keeps the local labels in a note that survives a reload", async () => {
    const { a, b } = pair();
    await a.storage.writeVaultFile("labels.json", '{"v":1,\n"x":1}\n', { expectedRev: null });
    await a.engine.sync();
    await b.engine.sync();
    const ra = await a.storage.readVaultFile("labels.json");
    const rb = await b.storage.readVaultFile("labels.json");
    await a.storage.writeVaultFile("labels.json", '{"v":1,\n"x":2}\n', { expectedRev: ra.rev });
    await b.storage.writeVaultFile("labels.json", '{"v":1,\n"x":3}\n', { expectedRev: rb.rev });
    await a.engine.sync();
    const r = await b.engine.sync();
    expect(r.items.map((i) => i.kind)).toEqual(["labels-conflict"]);
    expect((await b.storage.readVaultFile("labels.json")).text).toContain('"x":2');
    const notes = await texts(b.storage);
    expect(notes).toHaveLength(1);
    expect(notes[0]).toContain("Conflict: labels.json");
    expect(notes[0]).toContain('"x":3');
  });

  it("a copy kept after an apply-retry is reused, not made again, on the next sync", async () => {
    const fake = new FakeGitHub();
    const a = makeDevice({ fake, label: "a", idStart: 100 });
    await a.storage.create(note(idA, "# Shop\n\nmilk\n"));
    await a.engine.sync();
    const inner = new MemoryBackend();
    const b0 = makeDevice({ fake, storage: inner, label: "b", idStart: 200 });
    await b0.engine.sync();
    const ra = (await a.storage.list())[0]!;
    await a.storage.write(idA, note(idA, "# Shop\n\noat milk\n"), { expectedRev: ra.rev });
    await a.engine.sync();
    const rb = (await inner.list())[0]!;
    await inner.write(idA, note(idA, "# Shop\n\nmilk and eggs\n"), { expectedRev: rb.rev });
    const racing = flaky(inner, (m) => {
      if (m === "write") throw new StorageError("conflict", "editor save", "x");
    });
    const b1 = makeDevice({ fake, storage: racing, label: "b", idStart: 200 });
    await b1.store.save(b0.store.current!);
    const r = await b1.engine.sync();
    expect(r.items.some((i) => i.kind === "apply-retry")).toBe(true);
    expect(await inner.list()).toHaveLength(2);
    const b2 = makeDevice({ fake, storage: inner, label: "b", idStart: 300 });
    await b2.store.save(b1.store.current!);
    await b2.engine.sync();
    expect(await inner.list()).toHaveLength(2);
  });

  it("remote note bytes that are not UTF-8 are left alone", async () => {
    const { fake, a } = pair();
    fake.seed({ "bad.md": new Uint8Array([0xff, 0xfe, 0x41]), "ok.md": note(idA, "# ok\n") });
    const r = await a.engine.sync();
    expect(r.error).toBeUndefined();
    expect((await a.storage.list()).map((s) => s.id)).toEqual([idA]);
    expect(r.items.map((i) => i.kind)).toContain("untouched-remote");
    expect(Object.keys(fake.files())).toContain("bad.md");
  });

  it("a null from readMany is confirmed with a single read", async () => {
    const fake = new FakeGitHub();
    const inner = new MemoryBackend();
    await inner.create(note(idA, "# One\n"));
    const odd = new Proxy(inner, {
      get(t, p) {
        if (p === "readMany") return (ids: string[]) => Promise.resolve(ids.map(() => null));
        const v = (t as unknown as Record<string | symbol, unknown>)[p];
        return typeof v === "function" ? (v as (...a: unknown[]) => unknown).bind(t) : v;
      },
    });
    const d = makeDevice({ fake, storage: odd });
    const r = await d.engine.sync();
    expect(r.error).toBeUndefined();
    expect(Object.keys(fake.files())).toContain("One.md");
  });
});

describe("copy before overwrite", () => {
  it("a crash between the Conflict copy and the write keeps the local text and makes one copy", async () => {
    const fake = new FakeGitHub();
    const a = makeDevice({ fake, label: "a", idStart: 100 });
    await a.storage.create(note(idA, "# Shop\n\nmilk\n"));
    await a.engine.sync();
    const inner = new MemoryBackend();
    const b0 = makeDevice({ fake, storage: inner, label: "b", idStart: 200 });
    await b0.engine.sync();
    const ra = (await a.storage.list())[0]!;
    await a.storage.write(idA, note(idA, "# Shop\n\noat milk\n"), { expectedRev: ra.rev });
    await a.engine.sync();
    const rb = (await inner.list())[0]!;
    await inner.write(idA, note(idA, "# Shop\n\nmilk and eggs\n"), { expectedRev: rb.rev });
    const crashing = flaky(inner, (m) => {
      if (m === "write") throw new Error("device lost power");
    });
    const b1 = makeDevice({ fake, storage: crashing, label: "b", idStart: 200 });
    await b1.store.save(b0.store.current!);
    expect((await b1.engine.sync()).outcome).toBe("failed");
    expect((await texts(inner)).join()).toContain("milk and eggs");
    const b2 = makeDevice({ fake, storage: inner, label: "b", idStart: 300 });
    await b2.store.save(b0.store.current!);
    expect((await b2.engine.sync()).outcome).toBe("synced");
    await a.engine.sync();
    const all = await texts(inner);
    expect(all).toHaveLength(2);
    expect(all.filter((t) => t.includes("Conflict: Shop"))).toHaveLength(1);
    expect(all).toEqual(await texts(a.storage));
  });

  it("a remote labels.json that is not UTF-8 is left alone and reported", async () => {
    const { fake, a } = pair();
    fake.seed({ ".postapad/labels.json": new Uint8Array([0xff, 0xfe]) });
    await a.storage.writeVaultFile("labels.json", "{}\n", { expectedRev: null });
    const r = await a.engine.sync();
    expect(r.error).toBeUndefined();
    expect(r.items.map((i) => i.kind)).toEqual(["untouched-remote"]);
    expect((await a.storage.readVaultFile("labels.json")).text).toBe("{}\n");
  });
});

describe("a remote that no longer matches the last sync", () => {
  async function withTrash(): Promise<{ fake: FakeGitHub; a: Device }> {
    const { fake, a } = pair();
    await a.storage.create(note(idA, "# Keep\n"));
    await a.storage.create(note(idB, "# Old idea\n"));
    await a.storage.trash(idB);
    expect((await a.engine.sync()).outcome).toBe("synced");
    return { fake, a };
  }

  it("stops with branch-missing when the branch is gone: no purge, no push", async () => {
    const { fake, a } = await withTrash();
    const before = await texts(a.storage);
    fake.deleteBranch();
    const r = await a.engine.sync();
    expect(r.outcome).toBe("failed");
    expect(r.error?.code).toBe("branch-missing");
    expect(r.pushed).toBeNull();
    expect(fake.head()).toBeNull();
    expect(await texts(a.storage)).toEqual(before);
  });

  it("stops with history-rewritten when the remote is unrelated history without the trashed note", async () => {
    const { fake, a } = await withTrash();
    const before = await texts(a.storage);
    fake.seedOrphan({ "Other.md": note(idC, "# Other\n") });
    const head = fake.head();
    const r = await a.engine.sync();
    expect(r.outcome).toBe("failed");
    expect(r.error?.code).toBe("history-rewritten");
    expect(fake.head()).toBe(head);
    expect(await texts(a.storage)).toEqual(before);
  });

  it("still applies a remote purge when the remote continues the base", async () => {
    const { fake, a } = await withTrash();
    const b = makeDevice({ fake, label: "b", idStart: 200 });
    await b.engine.sync();
    await b.storage.purge(idB);
    await b.engine.sync();
    const r = await a.engine.sync();
    expect(r.error).toBeUndefined();
    expect(await a.storage.list({ in: "trash" })).toHaveLength(0);
  });

  it("applies a remote purge when the remote is more than 500 commits ahead of the base", async () => {
    const { fake, a } = await withTrash();
    const b = makeDevice({ fake, label: "b", idStart: 200 });
    await b.engine.sync();
    await b.storage.purge(idB);
    await b.engine.sync();
    for (let i = 0; i < 520; i++) fake.seed({ ...fake.files(), "pad.txt": String(i) });
    const r = await a.engine.sync();
    expect(r.error).toBeUndefined();
    expect(await a.storage.list({ in: "trash" })).toHaveLength(0);
    expect(fake.count("GET /git/commits/")).toBeLessThan(5);
  });

  it("a failed history check is a retryable network error, not history-rewritten", async () => {
    const { fake, a } = await withTrash();
    const b = makeDevice({ fake, label: "b", idStart: 200 });
    await b.engine.sync();
    await b.storage.purge(idB);
    await b.engine.sync();
    const before = await texts(a.storage);
    fake.faults.push({ match: "GET /compare/", networkError: true, times: 10 });
    const r = await a.engine.sync();
    expect(r.outcome).toBe("failed");
    expect(r.error?.code).toBe("network");
    expect(await texts(a.storage)).toEqual(before);
    fake.faults.length = 0;
    expect((await a.engine.sync()).error).toBeUndefined();
    expect(await a.storage.list({ in: "trash" })).toHaveLength(0);
  });
});

describe("skill files between two devices", () => {
  const NAME = "skills/proofread.md" as const;
  const skillTexts = async (s: StorageBackend): Promise<string[]> =>
    (await s.listVaultFiles("skills")).map((f) => `${f.name}|${f.text}`);

  it("carries an added skill, a one-sided edit and a deletion", async () => {
    const { a, b } = pair();
    await a.storage.writeVaultFile(NAME, "v1\n", { expectedRev: null });
    expect((await a.engine.sync()).outcome).toBe("synced");
    expect((await b.engine.sync()).error).toBeUndefined();
    expect(await skillTexts(b.storage)).toEqual([`${NAME}|v1\n`]);

    const rb = await b.storage.readVaultFile(NAME);
    await b.storage.writeVaultFile(NAME, "v2\n", { expectedRev: rb.rev });
    await b.engine.sync();
    await a.engine.sync();
    expect(await skillTexts(a.storage)).toEqual([`${NAME}|v2\n`]);

    const ra = await a.storage.readVaultFile(NAME);
    await a.storage.trashVaultFile(NAME, { expectedRev: ra.rev });
    expect((await a.engine.sync()).outcome).toBe("synced");
    await b.engine.sync();
    expect(await skillTexts(b.storage)).toEqual([]);
    expect((await b.engine.sync()).outcome).toBe("up-to-date");
  });

  it("an edit on one device wins over a deletion on the other", async () => {
    const { a, b } = pair();
    await a.storage.writeVaultFile(NAME, "v1\n", { expectedRev: null });
    await a.engine.sync();
    await b.engine.sync();
    const ra = await a.storage.readVaultFile(NAME);
    await a.storage.trashVaultFile(NAME, { expectedRev: ra.rev });
    await a.engine.sync();
    const rb = await b.storage.readVaultFile(NAME);
    await b.storage.writeVaultFile(NAME, "v2\n", { expectedRev: rb.rev });
    await b.engine.sync();
    await a.engine.sync();
    expect(await skillTexts(a.storage)).toEqual([`${NAME}|v2\n`]);
    expect(await skillTexts(b.storage)).toEqual([`${NAME}|v2\n`]);
  });

  it("keeps both texts of a conflicting skill and does not repeat the copy", async () => {
    const { a, b } = pair();
    await a.storage.writeVaultFile(NAME, "one\n", { expectedRev: null });
    await a.engine.sync();
    await b.engine.sync();
    const ra = await a.storage.readVaultFile(NAME);
    const rb = await b.storage.readVaultFile(NAME);
    await a.storage.writeVaultFile(NAME, "from a\n", { expectedRev: ra.rev });
    await b.storage.writeVaultFile(NAME, "from b\n", { expectedRev: rb.rev });
    await a.engine.sync();
    const r = await b.engine.sync();
    expect(r.items.map((i) => i.kind)).toEqual(["conflict-copy"]);
    const mine = await skillTexts(b.storage);
    expect(mine).toHaveLength(2);
    expect(mine).toContain(`${NAME}|from a\n`);
    expect(
      mine.some((t) => t.startsWith("skills/proofread-conflict-") && t.endsWith("|from b\n")),
    ).toBe(true);
    await a.engine.sync();
    expect(await skillTexts(a.storage)).toEqual(mine);
    expect((await b.engine.sync()).outcome).toBe("up-to-date");
  });
  it("keeps a remote skill file that is not UTF-8 text, however many syncs follow", async () => {
    const fake = new FakeGitHub();
    const bad = new Uint8Array([0xff, 0xfe, 0x41, 0x80]);
    fake.seed({ ".postapad/skills/bin.md": bad });
    const before = fake.files()[".postapad/skills/bin.md"];
    const a = makeDevice({ fake, label: "a", idStart: 100 });
    await a.storage.writeVaultFile("skills/bin.md", "local text\n", { expectedRev: null });
    for (let i = 0; i < 3; i++) {
      const r = await a.engine.sync();
      expect(r.error).toBeUndefined();
      expect(fake.files()[".postapad/skills/bin.md"]).toBe(before);
      expect(await skillTexts(a.storage)).toEqual(["skills/bin.md|local text\n"]);
    }
  });

  it("never deletes a skill file from the repository only because storage does not list it", async () => {
    const fake = new FakeGitHub();
    const inner = new MemoryBackend();
    let hide = false;
    const storage = new Proxy(inner, {
      get(target, prop) {
        const v = (target as unknown as Record<string | symbol, unknown>)[prop];
        if (typeof v !== "function") return v;
        if (prop === "listVaultFiles") {
          return (...args: unknown[]) =>
            hide ? Promise.resolve([]) : (v as (...a: unknown[]) => unknown).apply(target, args);
        }
        return (...args: unknown[]) => (v as (...a: unknown[]) => unknown).apply(target, args);
      },
    }) as StorageBackend;
    const a = makeDevice({ fake, label: "a", idStart: 100, storage });
    await inner.writeVaultFile("skills/kept.md", "keep me\n", { expectedRev: null });
    expect((await a.engine.sync()).outcome).toBe("synced");
    expect(fake.files()[".postapad/skills/kept.md"]).toBe("keep me\n");
    hide = true;
    expect((await a.engine.sync()).error).toBeUndefined();
    expect(fake.files()[".postapad/skills/kept.md"]).toBe("keep me\n");
    hide = false;
    expect(await skillTexts(inner)).toEqual(["skills/kept.md|keep me\n"]);
  });

  it("a stale save of a pulled skill is a conflict, not an overwrite", async () => {
    const { a, b } = pair();
    await a.storage.writeVaultFile(NAME, "v1\n", { expectedRev: null });
    await a.engine.sync();
    await b.engine.sync();
    const stale = await b.storage.readVaultFile(NAME);
    const ra = await a.storage.readVaultFile(NAME);
    await a.storage.writeVaultFile(NAME, "v2\n", { expectedRev: ra.rev });
    await a.engine.sync();
    await b.engine.sync();
    await expect(
      b.storage.writeVaultFile(NAME, "stale\n", { expectedRev: stale.rev }),
    ).rejects.toMatchObject({ code: "conflict" });
    expect(await skillTexts(b.storage)).toEqual([`${NAME}|v2\n`]);
  });
  it("a skill file storage cannot read is left alone and reported, and the sync goes on", async () => {
    const fake = new FakeGitHub();
    const inner = new MemoryBackend();
    let broken = false;
    const storage = new Proxy(inner, {
      get(target, prop) {
        const v = (target as unknown as Record<string | symbol, unknown>)[prop];
        if (typeof v !== "function") return v;
        return (...args: unknown[]) => {
          if (broken && prop === "listVaultFiles") return Promise.resolve([]);
          if (broken && prop === "readVaultFile" && args[0] === "skills/odd.md") {
            return Promise.reject(new StorageError("invalid-input", "A link is not allowed."));
          }
          return (v as (...a: unknown[]) => unknown).apply(target, args);
        };
      },
    }) as StorageBackend;
    const a = makeDevice({ fake, label: "a", idStart: 100, storage });
    await inner.writeVaultFile("skills/odd.md", "odd\n", { expectedRev: null });
    await a.engine.sync();
    broken = true;
    for (let i = 0; i < 2; i++) {
      const r = await a.engine.sync();
      expect(r.error).toBeUndefined();
      expect(r.items.map((x) => x.kind)).toContain("untouched-remote");
      expect(fake.files()[".postapad/skills/odd.md"]).toBe("odd\n");
    }
  });

  it("keeps reporting a non-UTF-8 remote skill while the local copy differs from the base", async () => {
    const fake = new FakeGitHub();
    fake.seed({ ".postapad/skills/bin.md": new Uint8Array([0xff, 0xfe, 0x41, 0x80]) });
    const a = makeDevice({ fake, label: "a", idStart: 100 });
    await a.storage.writeVaultFile("skills/bin.md", "local\n", { expectedRev: null });
    for (let i = 0; i < 2; i++) {
      const r = await a.engine.sync();
      expect(r.items.map((x) => x.kind)).toContain("untouched-remote");
    }
  });
});
