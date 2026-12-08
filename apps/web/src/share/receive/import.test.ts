// Importing a received share bundle: identical notes skipped, keep-both or skip on conflicts, attachments follow their
// note, label definitions merged by adding only the missing ones, and no way at all to overwrite stored data.
import { describe, expect, it } from "vitest";
import {
  createLabelsFile,
  createNoteText,
  openShareBundle,
  parseNote,
  ulid,
  writeShareBundle,
  type ShareBundle,
  type ShareNoteAction,
  type Ulid,
  planShareImport,
} from "@postapad/core";
import { withNewId } from "../../io/importPlan";
import {
  addSummaries,
  groupOfPath,
  importShare,
  missingLabels,
  newImportProgress,
  openReceived,
  type NewLabel,
  type ShareImportTarget,
} from "./import";

const enc = (s: string) => new TextEncoder().encode(s);
const text = (id: string, body: string) =>
  createNoteText(
    { id: id as Ulid, created: "2026-12-05T00:00:00.000Z", updated: "2026-12-05T00:00:00.000Z" },
    body,
  );

interface Stored {
  id: string;
  text: string;
  group: string;
}

/** A vault in memory that can only grow, plus a log of every call the import made. */
class FakeVault implements ShareImportTarget {
  notes = new Map<string, Stored>();
  blobs = new Map<string, Uint8Array>();
  labels: NewLabel[] = [];
  calls: string[] = [];

  constructor(initial: Stored[] = [], labels: NewLabel[] = []) {
    for (const s of initial) this.notes.set(s.id, s);
    this.labels = [...labels];
  }

  existingTexts(ids: readonly string[]) {
    this.calls.push("existingTexts");
    const out = new Map<string, string>();
    for (const id of ids) {
      const s = this.notes.get(id);
      if (s) out.set(id, s.text);
    }
    return Promise.resolve(out);
  }
  addNotes(items: readonly { text: string; group: string }[]) {
    this.calls.push("addNotes");
    return Promise.resolve(
      items.map((i) => {
        const id = parseNote(i.text).id!;
        if (this.notes.has(id)) throw new Error(`overwrite attempted for ${id}`);
        this.notes.set(id, { id, text: i.text, group: i.group });
        return id;
      }),
    );
  }
  addAttachment(noteId: string, name: string, data: Uint8Array) {
    this.calls.push("addAttachment");
    const key = `${noteId}/${name}`;
    if (this.blobs.has(key)) throw new Error(`overwrite attempted for ${key}`);
    this.blobs.set(key, data);
    return Promise.resolve();
  }
  labelNames() {
    this.calls.push("labelNames");
    return this.labels.map((l) => l.name);
  }
  addLabels(labels: readonly NewLabel[]) {
    this.calls.push("addLabels");
    this.labels = [...this.labels, ...labels];
    return Promise.resolve(true);
  }
  newId() {
    return ulid();
  }
  withNewId(t: string, id: string) {
    return withNewId(t, id as Ulid);
  }
}

function bundle(
  notes: { id: string; text: string; path?: string }[],
  options: {
    attachments?: { noteId: string; name: string; data: Uint8Array }[];
    labels?: { name: string; color: string }[];
  } = {},
): ShareBundle {
  const bytes = writeShareBundle({
    created: "2026-12-08T10:00:00Z",
    generator: "postapad-web test",
    notes: notes.map((n) => ({ id: n.id, path: n.path ?? `${n.id}.md`, data: enc(n.text) })),
    attachments: (options.attachments ?? []).map((a) => ({
      noteId: a.noteId,
      path: `attachments/${a.noteId}/${a.name}`,
      data: a.data,
    })),
    ...(options.labels
      ? {
          vaultFiles: [
            {
              path: ".postapad/labels.json",
              data: enc(
                createLabelsFile(
                  options.labels.map((l) => ({
                    name: l.name,
                    color: l.color as NewLabel["color"],
                    slot: null,
                  })),
                ),
              ),
            },
          ],
        }
      : {}),
  });
  const r = openShareBundle(bytes);
  if (r.status !== "ok" || r.kind !== "bundle") throw new Error("test bundle did not open");
  return r;
}

describe("share import", () => {
  it("imports new notes into their group and skips identical ones", async () => {
    const a = ulid();
    const b = ulid();
    const vault = new FakeVault([{ id: b, text: text(b, "same"), group: "" }]);
    const s = await importShare(
      bundle([
        { id: a, text: text(a, "new"), path: "Work/Plans/a.md" },
        { id: b, text: text(b, "same") },
      ]),
      "keep-both",
      vault,
    );
    expect(s).toMatchObject({ imported: 1, identical: 1, keptBoth: 0, skipped: 0, failed: 0 });
    expect(vault.notes.get(a)).toMatchObject({ text: text(a, "new"), group: "Work/Plans" });
    expect(vault.notes.size).toBe(2);
  });

  it("keeps both on a conflict by default: the stored note is untouched, the received one gets a new id", async () => {
    const id = ulid();
    const mine = text(id, "mine");
    const vault = new FakeVault([{ id, text: mine, group: "" }]);
    const received = bundle([{ id, text: text(id, "theirs") }]);
    const s = await importShare(received, "keep-both", vault);
    expect(s).toMatchObject({ imported: 0, keptBoth: 1 });
    expect(vault.notes.get(id)!.text).toBe(mine);
    const copy = [...vault.notes.values()].find((n) => n.id !== id)!;
    expect(copy.text).toContain("theirs");
    expect(copy.text).not.toContain(`id: ${id}`);
  });

  it("skips conflicting notes when asked, and stores nothing for them", async () => {
    const id = ulid();
    const vault = new FakeVault([{ id, text: text(id, "mine"), group: "" }]);
    const s = await importShare(bundle([{ id, text: text(id, "theirs") }]), "skip", vault);
    expect(s).toMatchObject({ imported: 0, keptBoth: 0, skipped: 1 });
    expect(vault.notes.size).toBe(1);
    expect(vault.calls).not.toContain("addNotes");
  });

  it("retry after a partial import stores only what is missing, once", async () => {
    const [a, b, c] = [ulid(), ulid(), ulid()];
    const conflicted = ulid();
    const vault = new FakeVault([{ id: conflicted, text: text(conflicted, "mine"), group: "" }]);
    // Storage is full for the second note on the first try.
    const realAdd = vault.addNotes.bind(vault);
    let full = true;
    (vault as ShareImportTarget).addNotes = async (items) => {
      const out = await realAdd(items.filter((_, i) => !(full && i === 1)));
      return full ? [out[0] ?? null, null, ...out.slice(1)].slice(0, items.length) : out;
    };
    const received = bundle(
      [
        { id: a, text: text(a, "one") },
        { id: b, text: text(b, "two") },
        { id: c, text: text(c, "three") },
        { id: conflicted, text: text(conflicted, "theirs") },
      ],
      { attachments: [{ noteId: a, name: "x.bin", data: Uint8Array.of(1) }] },
    );
    const progress = newImportProgress();
    const first = await importShare(received, "keep-both", vault, progress);
    expect(first.failed).toBe(1);
    const countAfterFirst = vault.notes.size;
    full = false;
    const second = await importShare(received, "keep-both", vault, progress);
    expect(second.failed).toBe(0);
    expect(second.imported).toBe(1); // only the note that failed
    expect(second.keptBoth).toBe(0); // the conflicting note is not copied a second time
    expect(vault.notes.size).toBe(countAfterFirst + 1);
    const total = addSummaries(first, second);
    expect(total).toMatchObject({ imported: 3, keptBoth: 1, attachments: 1, failed: 0 });
  });

  it("refuses bytes that are not a share bundle", async () => {
    expect((await openReceived(enc("not a zip"), new FakeVault())).ok).toBe(false);
  });

  it("counts conflicts before importing so the user is asked once", async () => {
    const a = ulid();
    const b = ulid();
    const vault = new FakeVault([
      { id: a, text: text(a, "mine"), group: "" },
      { id: b, text: text(b, "same"), group: "" },
    ]);
    const writer = bundle([
      { id: a, text: text(a, "theirs") },
      { id: b, text: text(b, "same") },
    ]);
    const bytes = writeShareBundle({
      created: "2026-12-08T10:00:00Z",
      generator: "t",
      notes: writer.notes.map((n) => ({ id: n.id!, path: n.path!, data: n.data! })),
    });
    const opened = await openReceived(bytes, vault);
    expect(opened.ok && opened.conflicts).toBe(1);
  });

  it("stores attachments with their note, under the copy's id for a kept copy, and never for a skipped note", async () => {
    const fresh = ulid();
    const taken = ulid();
    const same = ulid();
    const vault = new FakeVault([
      { id: taken, text: text(taken, "mine"), group: "" },
      { id: same, text: text(same, "same"), group: "" },
    ]);
    const att = (noteId: string) => ({ noteId, name: "a.png", data: Uint8Array.of(1, 2, 3) });
    const b = bundle(
      [
        { id: fresh, text: text(fresh, "x") },
        { id: taken, text: text(taken, "theirs") },
        { id: same, text: text(same, "same") },
      ],
      { attachments: [att(fresh), att(taken), att(same)] },
    );
    const s = await importShare(b, "keep-both", vault);
    expect(s.attachments).toBe(2);
    expect(vault.blobs.has(`${fresh}/a.png`)).toBe(true);
    expect(vault.blobs.has(`${taken}/a.png`)).toBe(false);
    expect(vault.blobs.has(`${same}/a.png`)).toBe(false);
    const copy = [...vault.notes.keys()].find((k) => ![fresh, taken, same].some((x) => x === k))!;
    expect(vault.blobs.has(`${copy}/a.png`)).toBe(true);

    const skipVault = new FakeVault([{ id: taken, text: text(taken, "mine"), group: "" }]);
    await importShare(b, "skip", skipVault);
    expect([...skipVault.blobs.keys()].some((k) => k.startsWith(taken))).toBe(false);
  });

  it("adds only the label definitions the vault lacks and never changes an existing one", async () => {
    const id = ulid();
    const vault = new FakeVault([], [{ name: "Urgent", color: "red" }]);
    const s = await importShare(
      bundle([{ id, text: text(id, "[urgent] [later]") }], {
        labels: [
          { name: "urgent", color: "blue" },
          { name: "later", color: "pink" },
        ],
      }),
      "keep-both",
      vault,
    );
    expect(s.labelsAdded).toBe(1);
    expect(vault.labels).toEqual([
      { name: "Urgent", color: "red" },
      { name: "later", color: "gray" }, // a color this vault does not know shows as gray
    ]);
  });

  it("missingLabels ignores a bundle without a labels file", () => {
    const id = ulid();
    const b = bundle([{ id, text: text(id, "x") }]);
    expect(missingLabels(planShareImport(b, new Map()), [])).toEqual([]);
  });

  it("groupOfPath", () => {
    expect(groupOfPath("a.md")).toBe("");
    expect(groupOfPath("Work/a.md")).toBe("Work");
    expect(groupOfPath("Work/Plans/a.md")).toBe("Work/Plans");
  });
});

describe("there is no overwrite path", () => {
  // Every planned action, for every combination of stored state and choice, only adds or skips.
  const ADDING_OR_SKIPPING: readonly ShareNoteAction[] = [
    "import",
    "import-copy",
    "skip-identical",
    "skip-conflict",
  ];

  it("the plan has no action that replaces a stored note, for any input and choice", () => {
    const fresh = ulid();
    const taken = ulid();
    const same = ulid();
    const b = bundle([
      { id: fresh, text: text(fresh, "x") },
      { id: taken, text: text(taken, "theirs") },
      { id: same, text: text(same, "same") },
    ]);
    for (const choice of ["keep-both", "skip"] as const) {
      const existing = new Map([
        [taken, "0".repeat(64)],
        [same, ""],
      ]);
      for (const n of planShareImport(b, existing, choice).notes)
        expect(ADDING_OR_SKIPPING).toContain(n.action);
    }
  });

  it("the import target offers only adding methods", () => {
    const allowed = [
      "addAttachment",
      "addLabels",
      "addNotes",
      "existingTexts",
      "labelNames",
      "newId",
      "withNewId",
    ];
    const target: Record<keyof ShareImportTarget, true> = {
      addAttachment: true,
      addLabels: true,
      addNotes: true,
      existingTexts: true,
      labelNames: true,
      newId: true,
      withNewId: true,
    };
    // A method added to the interface makes this object incomplete (a type error) and this list differ.
    expect(Object.keys(target).sort()).toEqual(allowed);
  });

  it("importing over a full vault never touches a stored note, attachment or label", async () => {
    const ids = [ulid(), ulid(), ulid()];
    const stored: Stored[] = ids.map((id, i) => ({
      id,
      text: text(id, i === 0 ? "same" : `mine ${String(i)}`),
      group: "",
    }));
    const received = bundle(
      ids.map((id, i) => ({ id, text: text(id, i === 0 ? "same" : `theirs ${String(i)}`) })),
      {
        attachments: ids.map((noteId) => ({ noteId, name: "f.bin", data: Uint8Array.of(9) })),
        labels: [{ name: "Shared", color: "green" }],
      },
    );
    for (const choice of ["keep-both", "skip"] as const) {
      const vault = new FakeVault(
        stored.map((s) => ({ ...s })),
        [{ name: "Shared", color: "purple" }],
      );
      for (const id of ids) vault.blobs.set(`${id}/f.bin`, Uint8Array.of(1));
      // FakeVault throws on any write to an existing note or attachment.
      await importShare(received, choice, vault);
      for (const s of stored) expect(vault.notes.get(s.id)!.text).toBe(s.text);
      for (const id of ids) expect([...vault.blobs.get(`${id}/f.bin`)!]).toEqual([1]);
      expect(vault.labels[0]).toEqual({ name: "Shared", color: "purple" });
      expect(vault.labels).toHaveLength(1);
    }
  });
});
