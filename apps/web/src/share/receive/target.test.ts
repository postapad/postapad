// The app's import target reaches storage only through adding calls: an import over notes that exist calls no write,
// move, trash, purge, restore or vault-file write, and label definitions are only ever appended.
import { beforeEach, describe, expect, it, vi } from "vitest";
import {
  MemoryBackend,
  createLabelsFile,
  createNoteText,
  openShareBundle,
  ulid,
  writeShareBundle,
  type ShareBundle,
  type StorageBackend,
  type Ulid,
} from "@postapad/core";
import { importShare } from "./import";
import { appShareImportTarget } from "./target";

interface Def {
  name: string;
  color: string;
}
const state = vi.hoisted((): { backend: unknown; defs: Def[]; setDefs: Def[][] } => ({
  backend: null,
  defs: [],
  setDefs: [],
}));

vi.mock("../../notes/store", () => ({
  getBackend: () => state.backend,
  runBulk: <T>(fn: () => Promise<T>) => fn(),
}));
vi.mock("../../labels/store", () => ({
  getLabelDefs: () => state.defs,
  setLabelDefs: (next: Def[]) => {
    state.setDefs.push(next);
    return Promise.resolve(true);
  },
}));

const enc = (s: string) => new TextEncoder().encode(s);
const text = (id: string, body: string) =>
  createNoteText(
    { id: id as Ulid, created: "2026-12-05T00:00:00.000Z", updated: "2026-12-05T00:00:00.000Z" },
    body,
  );

/** Wraps a backend and records every method called on it. */
function recording(b: StorageBackend): { backend: StorageBackend; calls: string[] } {
  const calls: string[] = [];
  const backend = new Proxy(b, {
    get(target, prop, receiver) {
      const v: unknown = Reflect.get(target, prop, receiver);
      if (typeof v !== "function") return v;
      return (...args: unknown[]) => {
        calls.push(String(prop));
        return (v as (...a: unknown[]) => unknown).apply(target, args);
      };
    },
  });
  return { backend, calls };
}

const MUTATING = [
  "write",
  "move",
  "trash",
  "restore",
  "purge",
  "trashBlob",
  "restoreBlob",
  "writeVaultFile",
  "trashVaultFile",
  "renameGroup",
  "deleteGroup",
  "trashGroup",
  "restoreRevision",
];

describe("app import target", () => {
  beforeEach(() => {
    state.defs = [{ name: "Urgent", color: "red" }];
    state.setDefs = [];
  });

  it("offers only adding methods", () => {
    expect(Object.keys(appShareImportTarget()).sort()).toEqual([
      "addAttachment",
      "addLabels",
      "addNotes",
      "existingTexts",
      "labelNames",
      "newId",
      "withNewId",
    ]);
  });

  it("imports over existing notes without one mutating storage call", async () => {
    const mem = new MemoryBackend();
    const same = ulid();
    const taken = ulid();
    const fresh = ulid();
    await mem.create(text(same, "same"));
    await mem.create(text(taken, "mine"));
    const { backend, calls } = recording(mem);
    state.backend = backend;
    const bytes = writeShareBundle({
      created: "2026-12-08T10:00:00Z",
      generator: "t",
      notes: [same, taken, fresh].map((id) => ({
        id,
        path: `${id}.md`,
        data: enc(text(id, id === same ? "same" : "theirs")),
      })),
      vaultFiles: [
        {
          path: ".postapad/labels.json",
          data: enc(
            createLabelsFile([
              { name: "urgent", color: "blue", slot: null },
              { name: "Later", color: "green", slot: null },
            ]),
          ),
        },
      ],
    });
    const opened = openShareBundle(bytes) as ShareBundle;
    for (const choice of ["keep-both", "skip"] as const) {
      calls.length = 0;
      await importShare(opened, choice, appShareImportTarget());
      expect(calls.filter((c) => MUTATING.includes(c))).toEqual([]);
    }
    expect((await mem.read(taken)).text).toBe(text(taken, "mine"));
    expect((await mem.read(same)).text).toBe(text(same, "same"));
    // Labels: the existing list comes first, unchanged; only the missing one is appended.
    for (const next of state.setDefs) {
      expect(next[0]).toEqual({ name: "Urgent", color: "red" });
      expect(next.map((d) => d.name)).toEqual(["Urgent", "Later"]);
    }
  });
});
