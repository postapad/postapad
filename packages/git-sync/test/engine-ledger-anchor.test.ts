// The ledger head file rides along with the sync commit (docs/LEDGER.md 5.2).
import { describe, expect, it } from "vitest";
import { createNoteText } from "@postapad/core";
import { FakeGitHub } from "./support/fake-github";
import { makeDevice, ulidOf } from "./support/device";

const LEDGER = "01ARZ3NDEKTSV4RRFFQ69G5FAV";
const OTHER = "01BX5ZZKBKACTAV9WEVGEMMVRY";
const PATH = `.postapad/ledger/${LEDGER}.head`;
const H1 = "a".repeat(64);
const H2 = "b".repeat(64);
const CREATED = "2026-12-01T09:00:00+09:00";

const note = (id: string, body: string): string =>
  createNoteText({ id: id as never, created: CREATED, updated: CREATED }, body);

function movingHead(): {
  read: () => Promise<{ ledgerId: string; head: { seq: number; entryHash: string } }>;
  set: (seq: number, hash: string) => void;
} {
  let cur = { seq: 1, entryHash: H1 };
  return {
    read: () => Promise.resolve({ ledgerId: LEDGER, head: cur }),
    set: (seq, hash) => {
      cur = { seq, entryHash: hash };
    },
  };
}

describe("ledger head in sync commits", () => {
  it("commits the head file together with the notes", async () => {
    const fake = new FakeGitHub();
    const h = movingHead();
    const a = makeDevice({ fake, ledgerHead: h.read });
    await a.storage.create(note(ulidOf(1), "hello"), { group: "" });
    const report = await a.engine.sync();
    expect(report.outcome).toBe("synced");
    expect(fake.files()[PATH]).toBe(`1 ${H1}\n`);
    expect(Object.keys(fake.files()).some((p) => p.endsWith(".md"))).toBe(true);
  });

  it("commits a head that moved even when nothing else changed", async () => {
    const fake = new FakeGitHub();
    const h = movingHead();
    const a = makeDevice({ fake, ledgerHead: h.read });
    await a.storage.create(note(ulidOf(1), "hello"), { group: "" });
    await a.engine.sync();
    const first = fake.head();
    await a.engine.sync();
    expect(fake.head()).toBe(first); // same head: no commit
    h.set(2, H2);
    await a.engine.sync();
    expect(fake.head()).not.toBe(first);
    expect(fake.files()[PATH]).toBe(`2 ${H2}\n`);
  });

  it("does not count a moving head as a pending change", async () => {
    const fake = new FakeGitHub();
    const h = movingHead();
    const a = makeDevice({ fake, ledgerHead: h.read });
    await a.storage.create(note(ulidOf(1), "hello"), { group: "" });
    await a.engine.sync();
    h.set(2, H2);
    expect((await a.engine.pendingChanges()).pending).toBe(0);
  });

  it("does not report another device's head file as untouched", async () => {
    const fake = new FakeGitHub();
    fake.seed({ [`.postapad/ledger/${OTHER}.head`]: `5 ${H2}\n` });
    const a = makeDevice({ fake, ledgerHead: movingHead().read });
    await a.storage.create(note(ulidOf(1), "hello"), { group: "" });
    const report = await a.engine.sync();
    expect(report.outcome).toBe("synced");
    expect(report.items.filter((i) => i.kind === "untouched-remote").map((i) => i.path)).toEqual(
      [],
    );
    expect(fake.files()[`.postapad/ledger/${OTHER}.head`]).toBe(`5 ${H2}\n`);
  });
});
