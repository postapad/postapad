import type { NoteRecord, NoteSummary } from "@postapad/core";
import { describe, expect, it } from "vitest";
import { buildEntry, type NoteEntry } from "../notes/model";
import { createVaultReader } from "./vault-reader";

const A = "01HZZZZZZZZZZZZZZZZZZZZZZA";
const B = "01HZZZZZZZZZZZZZZZZZZZZZZB";
const C = "01HZZZZZZZZZZZZZZZZZZZZZZC";

function rec(
  id: string,
  text: string,
  modifiedAt: number,
  trashedAt: number | null = null,
): NoteRecord {
  const summary = {
    id,
    rev: "1",
    title: text.split("\n")[0]!.replace(/^#\s*/u, ""),
    metadata: {},
    modifiedAt,
    trashedAt,
    group: "",
    readOnly: null,
  } as unknown as NoteSummary;
  return { ...summary, text };
}

const records = [
  rec(A, "# Trip plan\nWe fly to Lisbon.\n[travel]", 3),
  rec(B, "# Groceries\nMilk for the trip\n[home] [Travel]", 2),
  rec(C, "# Old trip\nLisbon secret", 1, 5),
];

function reader() {
  const entries: NoteEntry[] = records.map((r) => buildEntry(r));
  const reads: string[][] = [];
  const r = createVaultReader({
    entries: () => entries,
    definedNames: () => ["home", "travel"],
    labelNames: () => new Set(["home", "travel"]),
    readMany: (ids) => {
      reads.push([...ids]);
      return Promise.resolve(ids.map((id) => records.find((x) => x.id === id) ?? null));
    },
  });
  return { r, reads };
}
const sig = new AbortController().signal;

describe("web vault reader", () => {
  it("ranks by matched terms, title, then recency, with snippets from the text; trash is invisible", async () => {
    const { r } = reader();
    expect(await r.search("lisbon", 10, sig)).toEqual([
      { id: A, title: "Trip plan", snippet: "We fly to Lisbon." },
    ]);
    const hits = await r.search("trip milk", 10, sig);
    expect(hits.map((h) => h.id)).toEqual([B, A]); // B has both words; A only one
    expect(hits[0]!.snippet).toBe("Milk for the trip");
    expect(await r.search("lisbon", 0, sig)).toEqual([]);
  });

  it("reads a note's exact text by id in any case, never a trashed one", async () => {
    const { r } = reader();
    expect(await r.readNote(A.toLowerCase(), sig)).toEqual({
      id: A,
      title: "Trip plan",
      text: records[0]!.text,
    });
    expect(await r.readNote(C, sig)).toBeNull();
    expect(await r.readNote("missing", sig)).toBeNull();
  });

  it("lists labels with counts and the notes that carry one", async () => {
    const { r } = reader();
    expect(await r.listLabels(sig)).toEqual([
      { name: "home", count: 1 },
      { name: "travel", count: 1 },
    ]);
    expect((await r.notesWithLabel("Travel", 10, sig)).map((n) => n.id)).toEqual([A]);
    expect(await r.notesWithLabel("bogus", 10, sig)).toEqual([]);
    expect(await r.notesWithLabel("travel", 1, sig)).toEqual([{ id: A, title: "Trip plan" }]);
  });
});
