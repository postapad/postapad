import * as Y from "yjs";
import { updateMetadata, type MetadataPatch } from "@postapad/core";
import { describe, expect, it } from "vitest";
import {
  ORIGIN,
  adoptFallback,
  bodyHunks,
  bodyOf,
  checkGuestUpdate,
  compareLineage,
  countBrokenChars,
  createLineageDoc,
  isCaughtUp,
  materialize,
  materializedPrefix,
  newNoteDoc,
  nextEpoch,
  readAuthors,
  readLineage,
  rebase,
  setPrefix,
  shouldCompact,
  splitPrefix,
  stampAuthor,
  utf8Length,
  ydocFileName,
} from "./index";

const ID = "01JF0000000000000000000001";
const INFO = { noteId: ID, lineage: "01JF00000000000000000000A1", epoch: 1 };
const FILE = `---\r\nid: ${ID}\r\ntitle: 제목\r\nx-custom: keep\r\n---\r\n한 줄 😀\r\n둘\rlast`;

function join(hub: Y.Doc, clientId: number): Y.Doc {
  const doc = newNoteDoc(clientId);
  Y.applyUpdate(doc, Y.encodeStateAsUpdate(hub), ORIGIN.remote);
  return doc;
}

function send(from: Y.Doc, to: Y.Doc): void {
  Y.applyUpdate(to, Y.encodeStateAsUpdate(from, Y.encodeStateVector(to)), ORIGIN.remote);
}

describe("document model", () => {
  it("a guest materializes the hub's exact bytes and lineage", () => {
    const hub = createLineageDoc(FILE, INFO, 1);
    const guest = join(hub, 2);
    expect(materialize(guest)).toBe(FILE);
    expect(readLineage(guest)).toEqual(INFO);
  });

  it("rejects a bad epoch", () => {
    expect(() => createLineageDoc(FILE, { ...INFO, epoch: 0 }, 1)).toThrow(RangeError);
  });

  it("setPrefix accepts every core metadata edit of the materialized text", () => {
    const hub = createLineageDoc(FILE, INFO, 1);
    const edits: MetadataPatch[] = [
      { updated: "2026-12-08T10:00:00+09:00" },
      { title: "새 제목" },
      { topics: ["a", "b"], color: "blue" },
      { title: null },
      { pinned: true, archived: true, source: "x" },
    ];
    for (const patch of edits) {
      const next = updateMetadata(materialize(hub), patch);
      expect(setPrefix(hub, splitPrefix(next).prefix)).toBe(true);
      expect(materialize(hub)).toBe(next);
    }
  });

  it("stamps an author once", () => {
    const hub = createLineageDoc(FILE, INFO, 1);
    expect(stampAuthor(hub, 7, { deviceId: "d1", name: "Ana" })).toBe(true);
    expect(stampAuthor(hub, 7, { deviceId: "d2", name: "Bo" })).toBe(false);
    expect(readAuthors(hub).get(7)).toEqual({ deviceId: "d1", name: "Ana" });
  });
});

describe("checkGuestUpdate", () => {
  it("accepts a plain edit", () => {
    const hub = createLineageDoc(FILE, INFO, 1);
    const g = join(hub, 2);
    bodyOf(g).insert(0, "새 ");
    expect(checkGuestUpdate(hub, Y.encodeStateAsUpdate(g, Y.encodeStateVector(hub)))).toEqual({
      ok: true,
    });
  });

  it("refuses garbage bytes", () => {
    const hub = createLineageDoc(FILE, INFO, 1);
    const r = checkGuestUpdate(hub, new Uint8Array([0xff, 0xff, 0xff, 0x01, 0x02]));
    expect(r.ok).toBe(false);
  });

  it("refuses an update whose dependencies the hub lacks", () => {
    const hub = createLineageDoc(FILE, INFO, 1);
    const g = join(hub, 2);
    bodyOf(g).insert(0, "a");
    const first = Y.encodeStateAsUpdate(g, Y.encodeStateVector(hub));
    const sv = Y.encodeStateVector(g);
    bodyOf(g).insert(1, "b");
    const second = Y.encodeStateAsUpdate(g, sv);
    expect(checkGuestUpdate(hub, second)).toEqual({ ok: false, reason: "incomplete" });
    expect(checkGuestUpdate(hub, first)).toEqual({ ok: true });
  });

  it("refuses formatting in the body and unknown root types", () => {
    const hub = createLineageDoc(FILE, INFO, 1);
    const g = join(hub, 2);
    bodyOf(g).format(0, 2, { bold: true });
    expect(checkGuestUpdate(hub, Y.encodeStateAsUpdate(g, Y.encodeStateVector(hub)))).toEqual({
      ok: false,
      reason: "invalid-content",
    });
    const h = join(hub, 3);
    h.getMap("other").set("k", "v");
    expect(checkGuestUpdate(hub, Y.encodeStateAsUpdate(h, Y.encodeStateVector(hub)))).toEqual({
      ok: false,
      reason: "hub-only",
    });
  });

  it("never changes the hub doc", () => {
    const hub = createLineageDoc(FILE, INFO, 1);
    const before = Y.encodeStateAsUpdate(hub);
    const g = join(hub, 2);
    bodyOf(g).insert(0, "x");
    checkGuestUpdate(hub, Y.encodeStateAsUpdate(g));
    expect(Y.encodeStateAsUpdate(hub)).toEqual(before);
  });
});

describe("rebase", () => {
  it("whole-line hunks never split CRLF or surrogate pairs", () => {
    const before = "a\r\n😀b\r\nc";
    const after = "a\r\n😀B\r\nc";
    for (const h of bodyHunks(before, after)) {
      expect(h.from === 0 || /[\r\n]/.test(before[h.from - 1]!)).toBe(true);
      expect(before[h.from - 1] === "\r" && before[h.from] === "\n").toBe(false);
    }
    expect(bodyHunks(before, after)).toEqual([{ from: 3, to: 8, text: "😀B\r\n" }]);
  });

  it("an external edit and a concurrent guest edit both survive", () => {
    const hub = createLineageDoc(FILE, INFO, 1);
    const g = join(hub, 2);
    bodyOf(g).insert(0, ">");
    const ext = FILE.replace("last", "LAST");
    expect(rebase(hub, ext).kind).toBe("applied");
    send(g, hub);
    send(hub, g);
    expect(materialize(hub)).toBe(materialize(g));
    expect(materialize(hub)).toBe(ext.replace("한 줄", ">한 줄"));
  });

  it("a rebase is one transaction with the given origin", () => {
    const hub = createLineageDoc(FILE, INFO, 1);
    const origins: unknown[] = [];
    hub.on("afterTransaction", (tr: Y.Transaction) => origins.push(tr.origin));
    rebase(hub, FILE.replace("제목", "다른").replace("둘", "셋"));
    expect(origins).toEqual([ORIGIN.external]);
  });
});

describe("lineage", () => {
  it("compares lineages by id", () => {
    expect(compareLineage(null, INFO)).toBe("fresh");
    expect(compareLineage({ ...INFO, epoch: 5 }, INFO)).toBe("same");
    expect(compareLineage({ ...INFO, lineage: "01JF00000000000000000000A2" }, INFO)).toBe(
      "changed",
    );
    expect(() => compareLineage({ ...INFO, noteId: "X" }, INFO)).toThrow();
    expect(nextEpoch(null)).toBe(1);
    expect(nextEpoch(4)).toBe(5);
  });

  it("compaction needs both thresholds", () => {
    const text = "가".repeat(100_000); // 300,000 UTF-8 bytes
    expect(utf8Length(text)).toBe(300_000);
    expect(utf8Length("😀\uD800")).toBe(7);
    expect(shouldCompact(1_200_001, text)).toBe(true);
    expect(shouldCompact(1_200_000, text)).toBe(false);
    expect(shouldCompact(256 * 1024, "")).toBe(false);
    expect(shouldCompact(256 * 1024 + 1, "")).toBe(true);
  });

  it("names persisted docs and refuses path characters", () => {
    expect(ydocFileName(ID, INFO.lineage)).toBe(`${ID}.${INFO.lineage}.bin`);
    expect(() => ydocFileName("../x", INFO.lineage)).toThrow();
  });

  it("caught up means the hub has every local change", () => {
    const hub = createLineageDoc(FILE, INFO, 1);
    const g = join(hub, 2);
    expect(isCaughtUp(Y.encodeStateVector(g), Y.encodeStateVector(hub))).toBe(true);
    bodyOf(g).insert(0, "x");
    expect(isCaughtUp(Y.encodeStateVector(g), Y.encodeStateVector(hub))).toBe(false);
    send(g, hub);
    expect(isCaughtUp(Y.encodeStateVector(g), Y.encodeStateVector(hub))).toBe(true);
  });

  it("a clean fallback lands on the new lineage as one local edit", () => {
    const next = createLineageDoc(
      FILE,
      { ...INFO, lineage: "01JF00000000000000000000A2", epoch: 2 },
      1,
    );
    const g = join(next, 2);
    expect(adoptFallback(g, FILE.replace("둘", "둘!"))).toBe(true);
    expect(materialize(g)).toBe(FILE.replace("둘", "둘!"));
    expect(adoptFallback(g, `\uFEFF${FILE}`)).toBe(false);
  });
});

describe("convergence (small seeded fuzz)", () => {
  function rng(seed: number): () => number {
    let s = seed >>> 0 || 1;
    return () => {
      s ^= s << 13;
      s ^= s >>> 17;
      s ^= s << 5;
      return (s >>> 0) / 0x1_0000_0000;
    };
  }
  const PIECES = [
    "한",
    "글자",
    "😀",
    "\u{1F469}\u200D\u{1F4BB}",
    "\r\n",
    "\n",
    "\r",
    "x\r\ny",
    "é",
    "- [ ] ",
  ];

  /** A UTF-16 index that never falls inside a surrogate pair or between CR and LF (what a binding sends). */
  function safeIndex(text: string, r: number): number {
    let i = Math.floor(r * (text.length + 1));
    while (i > 0 && i < text.length) {
      const prev = text.charCodeAt(i - 1);
      const cur = text.charCodeAt(i);
      if ((prev >= 0xd800 && prev <= 0xdbff) || (prev === 13 && cur === 10)) i--;
      else break;
    }
    return i;
  }

  it.each(Array.from({ length: 40 }, (_, i) => i + 1))("seed %i", (seed) => {
    const rand = rng(seed);
    const hub = createLineageDoc(FILE, INFO, 1);
    const guests = [join(hub, 2), join(hub, 3), join(hub, 4)];
    for (let round = 0; round < 12; round++) {
      for (const g of guests) {
        const text = bodyOf(g);
        const s = text.toJSON();
        if (rand() < 0.7 || s.length === 0) {
          text.insert(safeIndex(s, rand()), PIECES[Math.floor(rand() * PIECES.length)]!);
        } else {
          const from = safeIndex(s, rand());
          const to = safeIndex(s, from / s.length + rand() * 0.1);
          if (to > from) text.delete(from, to - from);
        }
        if (rand() < 0.5) {
          const u = Y.encodeStateAsUpdate(g, Y.encodeStateVector(hub));
          expect(checkGuestUpdate(hub, u)).toEqual({ ok: true });
          Y.applyUpdate(hub, u, ORIGIN.remote);
        }
      }
      if (rand() < 0.3) send(hub, guests[Math.floor(rand() * 3)]!);
    }
    for (const g of guests) send(g, hub);
    for (const g of guests) send(hub, g);
    const texts = new Set([hub, ...guests].map(materialize));
    expect(texts.size).toBe(1);
    expect(countBrokenChars(materialize(hub)).lone).toBe(0);
    expect(materializedPrefix(hub)).toBe(splitPrefix(FILE).prefix);
  });
});
