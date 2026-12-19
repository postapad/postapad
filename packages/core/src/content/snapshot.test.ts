import { describe, expect, it } from "vitest";
import { sha256, toHex, utf8Bytes } from "./sha256";
import {
  buildSnapshot,
  emptyGroupsOf,
  snapshotDelta,
  snapshotPage,
  type SnapshotNoteInput,
} from "./snapshot";

const A = "01JF8Z6Q3W5X7Y9A1B2C3D4E5A";
const B = "01JF8Z6Q3W5X7Y9A1B2C3D4E5B";
const C = "01JF8Z6Q3W5X7Y9A1B2C3D4E5C";

const note = (id: string, body: string, extra = ""): string =>
  `---\nid: ${id}\n${extra}---\n${body}`;

const notes: SnapshotNoteInput[] = [
  {
    id: A,
    group: "work",
    rev: "a1",
    text: note(
      A,
      `# Alpha\n\n- [ ] Task [todo] 📅 2026-12-10\nSee [[${B}]] and [[Gamma]] and [[${A}]]\n`,
      "pinned: true\ncolor: blue\n",
    ),
  },
  { id: B, group: "", rev: "b1", text: note(B, "# Beta\n\n![[" + C + "]]\n[[Nowhere]]\n") },
  {
    id: C,
    group: "work/sub",
    rev: "c1",
    text: note(C, "# Gamma\n\nPlain\n", "due: 2026-12-31\ntopics: [x]\n"),
  },
];

describe("sha256", () => {
  it("matches the NIST vectors", () => {
    expect(toHex(sha256(utf8Bytes("")))).toBe(
      "e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855",
    );
    expect(toHex(sha256(utf8Bytes("abc")))).toBe(
      "ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad",
    );
    expect(
      toHex(sha256(utf8Bytes("abcdbcdecdefdefgefghfghighijhijkijkljklmklmnlmnomnopnopq"))),
    ).toBe("248d6a61d20638b8e5c026930c3e6039a33ce45964ff2167f6ecedd419db06c1");
    expect(toHex(sha256(utf8Bytes("a".repeat(1000000))))).toBe(
      "cdc76e5c9914fb9281a1c7e284d73e67f1809a48a497200e046d39ccc7112cd0",
    );
  });

  it("encodes UTF-8 like TextEncoder", () => {
    expect([...utf8Bytes("a한😀\ud800")]).toEqual([
      0x61, 0xed, 0x95, 0x9c, 0xf0, 0x9f, 0x98, 0x80, 0xef, 0xbf, 0xbd,
    ]);
  });
});

describe("buildSnapshot", () => {
  const snap = buildSnapshot("v7", notes, ["todo"]);

  it("summarizes every note", () => {
    expect(snap.rev).toBe("v7");
    expect(snap.notes.map((n) => n.id)).toEqual([A, B, C]);
    expect(snap.notes[0]).toEqual({
      id: A,
      title: "Alpha",
      group: "work",
      topics: [],
      labels: ["todo"],
      start: null,
      due: null,
      color: "blue",
      shape: "square",
      pinned: true,
      archived: false,
      keys: {},
      rev: "a1",
    });
    expect(snap.notes[2]).toMatchObject({ title: "Gamma", due: "2026-12-31", topics: ["x"] });
  });

  it("carries the keys the format does not know, scalar values only", () => {
    const extra = [
      "status: doing",
      "count: 3",
      "done: false",
      "list: [a, b]",
      "empty:",
      "big: 9007199254740993",
      "pinned: true",
      "long: " + "x".repeat(1025),
    ].join("\n");
    const text = note(A, "# Alpha\n", extra + "\n");
    const one = buildSnapshot("v", [{ id: A, group: "", rev: "r", text }]);
    expect(one.notes[0]!.keys).toEqual({ status: "doing", count: 3, done: false });
    expect(one.notes[0]!.pinned).toBe(true);
  });

  it("keeps at most 64 keys and treats __proto__ as an ordinary key", () => {
    const many = Array.from({ length: 70 }, (_, i) => `k${String(i)}: ${String(i)}\n`).join("");
    const one = buildSnapshot("v", [
      { id: A, group: "", rev: "r", text: note(A, "x", "__proto__: polluted\n" + many) },
    ]);
    const keys = one.notes[0]!.keys;
    expect(Object.keys(keys)).toHaveLength(64);
    expect(Object.getPrototypeOf(keys)).toBe(Object.prototype);
    expect(Object.hasOwn(keys, "__proto__")).toBe(true);
    expect(({} as Record<string, unknown>).polluted).toBeUndefined();
  });

  it("reports a changed custom key in the delta", () => {
    const at = (status: string): ReturnType<typeof buildSnapshot> =>
      buildSnapshot("v" + status, [
        { id: A, group: "", rev: "r", text: note(A, "x", `status: ${status}\n`) },
      ]);
    const delta = snapshotDelta(at("todo"), at("done"));
    expect(delta.notes.map((n) => n.keys)).toEqual([{ status: "done" }]);
  });

  it("lists items with fingerprints", () => {
    expect(snap.items).toHaveLength(1);
    expect(snap.items[0]).toMatchObject({
      noteId: A,
      line: 2,
      kind: "checkbox",
      due: "2026-12-10",
    });
  });

  it("resolves links and note embeds, without self links, missing targets or duplicates", () => {
    expect(snap.links).toEqual([
      { from: A, to: B },
      { from: A, to: C },
      { from: B, to: C },
    ]);
  });
});

describe("empty groups", () => {
  it("lists groups that hold no note in them or below, sorted", () => {
    const snap = buildSnapshot(
      "v1",
      notes,
      [],
      ["", "work", "work/sub", "work/empty", "archive", "archive/x"],
    );
    expect(snap.emptyGroups).toEqual(["archive", "archive/x", "work/empty"]);
    expect(buildSnapshot("v1", notes).emptyGroups).toEqual([]);
    expect(emptyGroupsOf(["a", "a", "b/c"], [{ group: "b/c/d" }])).toEqual(["a"]);
  });

  it("goes on every page and into the delta", () => {
    const before = buildSnapshot("v1", notes, [], ["gone-soon"]);
    const after = buildSnapshot("v2", notes, [], ["gone-soon", "fresh"]);
    expect(snapshotPage(before, null, 1)?.emptyGroups).toEqual(["gone-soon"]);
    expect(snapshotDelta(before, after).emptyGroups).toEqual(["fresh", "gone-soon"]);
  });
});

describe("snapshotPage", () => {
  const snap = buildSnapshot("v7", notes, ["todo"]);

  it("pages through one revision with a cursor", () => {
    const p1 = snapshotPage(snap, null, 2)!;
    expect(p1.notes.map((n) => n.id)).toEqual([A, B]);
    expect(p1.items.map((i) => i.noteId)).toEqual([A]);
    expect(p1.links).toHaveLength(3);
    expect(p1.cursor).not.toBeNull();
    const p2 = snapshotPage(snap, p1.cursor, 2)!;
    expect(p2.rev).toBe("v7");
    expect(p2.notes.map((n) => n.id)).toEqual([C]);
    expect(p2.cursor).toBeNull();
  });

  it("refuses a cursor of another revision or a malformed one", () => {
    const p1 = snapshotPage(snap, null, 1)!;
    const other = buildSnapshot("v8", notes, ["todo"]);
    expect(snapshotPage(other, p1.cursor, 1)).toBeNull();
    expect(snapshotPage(snap, "x", 1)).toBeNull();
    expect(snapshotPage(snap, "99:v7", 1)).toBeNull();
  });

  it("clamps the limit and serves an empty vault in one page", () => {
    expect(snapshotPage(snap, null, 0)!.notes).toHaveLength(1);
    const empty = snapshotPage(buildSnapshot("v1", []), null);
    expect(empty).toEqual({
      rev: "v1",
      notes: [],
      items: [],
      links: [],
      emptyGroups: [],
      cursor: null,
    });
  });
});

describe("snapshotDelta", () => {
  it("lists changed and new notes with their items and links, and removed ids", () => {
    const before = buildSnapshot("v7", notes, ["todo"]);
    const changedA = {
      ...notes[0]!,
      rev: "a2",
      text: notes[0]!.text.replace("- [ ] Task", "- [x] Task"),
    };
    const after = buildSnapshot("v8", [changedA, notes[2]!], ["todo"]);
    const d = snapshotDelta(before, after);
    expect(d.rev).toBe("v8");
    expect(d.fromRev).toBe("v7");
    expect(d.notes.map((n) => n.id)).toEqual([A]);
    expect(d.items.map((i) => i.checked)).toEqual([true]);
    expect(d.links).toEqual([{ from: A, to: C }]);
    expect(d.removed).toEqual([B]);
  });
});
