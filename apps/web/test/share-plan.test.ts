import { describe, expect, it } from "vitest";
import {
  MemoryBackend,
  createNoteText,
  openShareBundle,
  parseLabelsFile,
  ulid,
  type ShareBundle,
  type Ulid,
} from "@postapad/core";
import {
  SHARE_PASSPHRASE_MIN_CHARS,
  decryptShareBundle,
  encryptShareBundle,
  generateSharePassphrase,
} from "@postapad/core/share/age";
import { countShareBlobs, readShareBlobs, readShareNotes } from "../src/share/collect";
import {
  buildShare,
  encryptedFileName,
  labelsFileText,
  passphraseLength,
  passphraseProblem,
  scopeIds,
  shareCreated,
  usedLabels,
  type ScopeEntry,
} from "../src/share/plan";

const enc = (s: string) => new TextEncoder().encode(s);
const dec = (b: Uint8Array) => new TextDecoder().decode(b);
const text = (id: string, body: string) =>
  createNoteText(
    { id: id as Ulid, created: "2026-12-05T00:00:00.000Z", updated: "2026-12-05T00:00:00.000Z" },
    body,
  );
const CREATED = "2026-12-08T10:20:30Z";

describe("scopeIds", () => {
  const entries: ScopeEntry[] = [
    { id: "a", group: "", trashedAt: null },
    { id: "b", group: "Work", trashedAt: null },
    { id: "c", group: "Work/Plans", trashedAt: null },
    { id: "d", group: "Workshop", trashedAt: null },
    { id: "e", group: "Work", trashedAt: 5 },
  ];
  const ctx = { currentId: "b", shownIds: ["c", "e", "a", "zzz"], group: "Work" };
  it("current is the one note, and nothing when it is in the trash or unknown", () => {
    expect(scopeIds("current", entries, ctx)).toEqual(["b"]);
    expect(scopeIds("current", entries, { ...ctx, currentId: "e" })).toEqual([]);
    expect(scopeIds("current", entries, { ...ctx, currentId: null })).toEqual([]);
  });
  it("shown keeps the sidebar order and drops trashed and unknown notes", () => {
    expect(scopeIds("shown", entries, ctx)).toEqual(["c", "a"]);
  });
  it("group takes the group and its subgroups, not a sibling with the same prefix", () => {
    expect(scopeIds("group", entries, ctx)).toEqual(["b", "c"]);
    expect(scopeIds("group", entries, { ...ctx, group: "" })).toEqual(["a", "b", "c", "d"]);
  });
  it("all leaves out the trash", () => {
    expect(scopeIds("all", entries, ctx)).toEqual(["a", "b", "c", "d"]);
  });
});

describe("labels", () => {
  const defs = [
    { name: "todo", color: "red" },
    { name: "idea", color: "blue" },
    { name: "later", color: "gray" },
  ];
  it("keeps only the labels some note uses, in definition order", () => {
    const used = usedLabels(["text [idea] and [todo]", "no labels, only [x] and `[later]`"], defs);
    expect(used.map((l) => l.name)).toEqual(["todo", "idea"]);
  });
  it("writes a labels file without hotkey slots, or none when no label is used", () => {
    expect(labelsFileText([])).toBeNull();
    const file = labelsFileText([defs[0]!]);
    const parsed = parseLabelsFile(file!);
    expect(parsed.status).toBe("valid");
    if (parsed.status === "valid")
      expect(parsed.entries.map((e) => [e.name, e.color, e.slot])).toEqual([["todo", "red", null]]);
  });
});

describe("buildShare", () => {
  const a = ulid();
  const b = ulid();
  const notes = [
    { id: b, text: text(b, "# Second\n[todo] item\n"), group: "Work/Plans", modifiedAt: 2 },
    { id: a, text: text(a, "# First\nbody\n"), group: "", modifiedAt: 1 },
  ];
  const input = {
    notes,
    blobs: [{ noteId: a, name: "pic.png", data: new Uint8Array([1, 2, 3]) }],
    labels: [
      { name: "todo", color: "red" },
      { name: "idea", color: "blue" },
    ],
    strategy: "title" as const,
    created: CREATED,
    generator: "postapad-web test",
  };

  it("writes a bundle the core reader opens with every item ok", () => {
    const built = buildShare(input);
    expect(built.noteCount).toBe(2);
    expect(built.attachmentCount).toBe(1);
    expect(built.labelNames).toEqual(["todo"]);
    expect(built.fileName).toBe("postapad-share-20261208-1020.zip");
    const opened = openShareBundle(built.bytes) as ShareBundle;
    expect(opened.kind).toBe("bundle");
    expect(opened.notes.map((n) => n.verdict)).toEqual(["ok", "ok"]);
    expect(opened.attachments.map((n) => n.verdict)).toEqual(["ok"]);
    expect(opened.vaultFiles.map((n) => n.verdict)).toEqual(["ok"]);
    expect(opened.unlisted).toEqual([]);
    const byId = new Map(opened.notes.map((n) => [n.id, n]));
    expect(dec(byId.get(a)!.data!)).toBe(notes[1]!.text);
    expect(byId.get(b)!.path).toBe("Work/Plans/Second.md");
    expect(byId.get(a)!.path).toBe("First.md");
    expect(opened.attachments[0]!.path).toBe(`attachments/${a}/pic.png`);
    expect(opened.vaultFiles[0]!.path).toBe(".postapad/labels.json");
  });

  it("is the same bytes every time", () => {
    expect(buildShare(input).bytes).toEqual(buildShare(input).bytes);
  });

  it("names a one-note bundle after the note and leaves out the labels file when none is used", () => {
    const built = buildShare({ ...input, notes: [notes[1]!], blobs: [] });
    expect(built.fileName).toBe("First.zip");
    expect(built.attachmentCount).toBe(0);
    const opened = openShareBundle(built.bytes) as ShareBundle;
    expect(opened.vaultFiles).toEqual([]);
  });

  it("does not carry an attachment of a note that is not shared", () => {
    const built = buildShare({ ...input, notes: [notes[0]!] });
    expect(built.attachmentCount).toBe(0);
  });

  it("shareCreated is UTC without milliseconds", () => {
    expect(shareCreated(new Date(Date.UTC(2026, 11, 8, 10, 20, 30, 999)))).toBe(CREATED);
  });
});

describe("encrypted output", () => {
  it("encrypts the bundle with a generated passphrase and reads back to the same bundle", async () => {
    const id = ulid();
    const built = buildShare({
      notes: [{ id, text: text(id, "secret"), group: "" }],
      blobs: [],
      labels: [],
      strategy: "title",
      created: CREATED,
      generator: "postapad-web test",
    });
    const pass = generateSharePassphrase();
    expect(passphraseProblem(pass, SHARE_PASSPHRASE_MIN_CHARS)).toBeNull();
    const sealed = await encryptShareBundle(built.bytes, { passphrase: pass });
    expect(encryptedFileName(built.fileName)).toBe(`${built.fileName}.age`);
    expect(sealed).not.toEqual(built.bytes);
    const plain = await decryptShareBundle(sealed, { passphrase: pass });
    expect(plain).toEqual(built.bytes);
    await expect(decryptShareBundle(sealed, { passphrase: pass + "x" })).rejects.toMatchObject({
      code: "wrong-key",
    });
  });

  it("counts passphrase length in code points", () => {
    expect(passphraseLength("가나다")).toBe(3);
    expect(passphraseLength("😀😀")).toBe(2);
    expect(passphraseProblem("가".repeat(11), SHARE_PASSPHRASE_MIN_CHARS)).toBe("short");
    expect(passphraseProblem("가".repeat(12), SHARE_PASSPHRASE_MIN_CHARS)).toBeNull();
  });
});

describe("collect", () => {
  it("reads notes, counts attachments and reads their bytes only on request", async () => {
    const be = new MemoryBackend();
    const id = ulid();
    await be.create(text(id, "# One\n"), { group: "G" });
    await be.putBlob(id, "a.bin", enc("12345"), { type: "application/octet-stream" });
    const notes = await readShareNotes(be, [id]);
    expect(notes).toHaveLength(1);
    expect(notes[0]!.group).toBe("G");
    expect(await countShareBlobs(be, [id])).toEqual({ count: 1, bytes: 5 });
    const blobs = await readShareBlobs(be, [id]);
    expect(blobs.map((x) => [x.noteId, x.name, dec(x.data)])).toEqual([[id, "a.bin", "12345"]]);
  });
});
