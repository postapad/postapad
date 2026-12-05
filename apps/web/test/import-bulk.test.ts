// Bulk import keeps every file byte for byte, or reports it as not imported with a reason.
import { afterEach, describe, expect, it } from "vitest";
import { MemoryBackend, StorageError, ulid } from "@postapad/core";
import { generateNotes } from "../../../fixtures/perf/generate";
import { importFiles } from "../src/io/actions";
import { planImport } from "../src/io/importPlan";
import { allEntries, resetNotesForTests, startNotes } from "../src/notes/store";

const enc = new TextEncoder();
const filesOf = (notes: { name: string; text: string }[]) =>
  notes.map((n) => ({ name: n.name, bytes: enc.encode(n.text) }));

afterEach(() => resetNotesForTests());

describe("bulk import", () => {
  it("plans all 3,000 generated files as ready, with their own text and unique ids", () => {
    const notes = generateNotes(3000);
    const items = planImport(filesOf(notes), new Set(), { now: Date.now(), newId: () => ulid() });
    expect(items).toHaveLength(3000);
    expect(items.filter((i) => i.status !== "ready")).toEqual([]);
    items.forEach((it, i) => {
      if (it.status === "ready") expect(it.text).toBe(notes[i]!.text);
    });
    expect(new Set(items.map((i) => (i.status === "refused" ? "" : i.id))).size).toBe(3000);
  });

  it("stores exactly 3,000 notes, byte-exact, and indexes all of them", async () => {
    const mem = new MemoryBackend();
    await startNotes(mem);
    const notes = generateNotes(3000);
    const progress: number[] = [];
    const sum = await importFiles(
      filesOf(notes),
      async () => "skip",
      (done) => progress.push(done),
    );
    expect(sum).toEqual({ imported: 3000, keptBoth: 0, skipped: 0, refused: [] });
    expect(progress.at(-1)).toBe(3000);
    const stored = await mem.list();
    expect(stored).toHaveLength(3000);
    const texts = new Set<string>();
    for (const s of stored) texts.add((await mem.read(s.id)).text);
    for (const n of notes) expect(texts.has(n.text), n.name).toBe(true);
    expect(allEntries()).toHaveLength(3000); // the in-memory index caught up after the bulk run
  });

  it("reports a file that cannot be stored and still imports the rest", async () => {
    const mem = new MemoryBackend();
    const notes = generateNotes(10);
    const badId = /id: (\w{26})/.exec(notes[4]!.text)![1]!;
    const realCreate = mem.create.bind(mem);
    mem.create = (text, options) =>
      text.includes(badId)
        ? Promise.reject(new StorageError("quota-exceeded", "disk full"))
        : realCreate(text, options);
    await startNotes(mem);
    const sum = await importFiles(filesOf(notes), async () => "skip");
    expect(sum.imported).toBe(9);
    expect(sum.refused).toEqual([{ name: notes[4]!.name, reason: "store-failed" }]);
    expect(await mem.list()).toHaveLength(9);
  });
});
