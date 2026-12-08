import { describe, expect, it } from "vitest";
import { createNoteText } from "../format/edit";
import type { Ulid } from "../format/types";
import { sha256Hex, utf8Decode, utf8Encode } from "./bytes";
import {
  ShareWriteError,
  openShareBundle,
  shareBundleFileName,
  shareDosDateTime,
  writeShareBundle,
} from "./bundle";
import { planShareImport } from "./import";
import {
  isUnsafeSharePath,
  parseShareManifest,
  serializeShareManifest,
  SHARE_MANIFEST_PATH,
} from "./manifest";
import { ZipError, crc32, readZip, writeZip } from "./zip";

const enc = (s: string): Uint8Array => new TextEncoder().encode(s);
const ID1 = "01JFD3R0000000000000000001";
const ID2 = "01JFD3R0000000000000000002";
const noteBytes = (id: string, body = "text\n"): Uint8Array =>
  utf8Encode(
    createNoteText(
      { id: id as Ulid, created: "2026-12-05T00:00:00.000Z", updated: "2026-12-05T00:00:00.000Z" },
      body,
    ),
  );

describe("bytes", () => {
  it("sha256 matches the FIPS 180-4 vectors", () => {
    expect(sha256Hex(new Uint8Array())).toBe(
      "e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855",
    );
    expect(sha256Hex(enc("abc"))).toBe(
      "ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad",
    );
    expect(sha256Hex(enc("abcdbcdecdefdefgefghfghighijhijkijkljklmklmnlmnomnopnopq"))).toBe(
      "248d6a61d20638b8e5c026930c3e6039a33ce45964ff2167f6ecedd419db06c1",
    );
    expect(sha256Hex(new Uint8Array(1_000_000).fill(0x61))).toBe(
      "cdc76e5c9914fb9281a1c7e284d73e67f1809a48a497200e046d39ccc7112cd0",
    );
  });
  it("sha256 handles every length around the 64-byte block edge", () => {
    for (const n of [55, 56, 57, 63, 64, 65, 119, 120, 128]) {
      const d = new Uint8Array(n).map((_, i) => (i * 7) & 0xff);
      // A view at a non-zero byte offset must hash the same.
      const shifted = new Uint8Array(n + 3).subarray(3);
      shifted.set(d);
      expect(sha256Hex(shifted)).toBe(sha256Hex(d));
    }
  });
  it("utf8 encode/decode agree with TextEncoder/TextDecoder", () => {
    for (const s of ["", "abc", "주간 회의", "﻿BOM", "😀 a\u0000b", "\ud800 lone"]) {
      expect(utf8Encode(s)).toEqual(new TextEncoder().encode(s));
      const strict = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true });
      expect(utf8Decode(utf8Encode(s))).toBe(strict.decode(utf8Encode(s)));
    }
  });
  it("utf8 decode refuses invalid input", () => {
    for (const b of [
      [0xff],
      [0xc0, 0x80],
      [0xed, 0xa0, 0x80],
      [0xf4, 0x90, 0x80, 0x80],
      [0xe2, 0x82],
    ])
      expect(utf8Decode(Uint8Array.from(b))).toBeNull();
  });
});

describe("zip", () => {
  it("crc32 matches the known check value", () => {
    expect(crc32(enc("123456789"))).toBe(0xcbf43926);
  });
  it("writes exact DOS words when given and local time for a Date", () => {
    const z = writeZip([{ name: "a", data: enc("x") }], { date: 0x5b88, time: 0x5000 });
    const v = new DataView(z.buffer);
    expect([v.getUint16(10, true), v.getUint16(12, true)]).toEqual([0x5000, 0x5b88]);
  });
  it("reports why an archive is refused", () => {
    const code = (b: Uint8Array): string => {
      try {
        readZip(b);
        return "ok";
      } catch (e) {
        return e instanceof ZipError ? e.code : "other";
      }
    };
    expect(code(new Uint8Array(10))).toBe("not-a-zip");
    const z = writeZip([{ name: "a.md", data: enc("hello") }]);
    expect(code(z)).toBe("ok");
    const c = Uint8Array.from(z);
    c[30 + 4] = c[30 + 4]! ^ 1;
    expect(code(c)).toBe("corrupt-zip");
    const m = Uint8Array.from(z);
    new DataView(m.buffer).setUint16(30 + 4 + 5 + 10, 8, true); // central method -> deflate
    expect(code(m)).toBe("unsupported-zip");
  });
});

describe("paths", () => {
  it("flags unsafe paths", () => {
    for (const p of [
      "",
      "/a.md",
      "C:a.md",
      "a\\b.md",
      "../a.md",
      "a/./b.md",
      "a//b.md",
      "a/",
      "a\u0085.md",
    ])
      expect(isUnsafeSharePath(p), p).toBe(true);
    for (const p of ["a.md", "그룹/장보기.md", "a b/c.d.md", ".postapad/labels.json"])
      expect(isUnsafeSharePath(p), p).toBe(false);
  });
});

describe("bundle", () => {
  const input = {
    created: "2026-12-08T23:59:59Z",
    generator: "test",
    notes: [
      { id: ID1, path: "a.md", data: noteBytes(ID1) },
      { id: ID2, path: "g/b.md", data: noteBytes(ID2, "본문\r\n") },
    ],
    attachments: [{ noteId: ID1, path: `attachments/${ID1}/x.bin`, data: Uint8Array.from([0, 1]) }],
  };

  it("round-trips through open and is deterministic", () => {
    const a = writeShareBundle(input);
    expect(writeShareBundle(input)).toEqual(a);
    const r = openShareBundle(a);
    if (r.status !== "ok" || r.kind !== "bundle") throw new Error("not a bundle");
    expect(r.notes.map((n) => n.verdict)).toEqual(["ok", "ok"]);
    expect(r.notes[1]!.data).toEqual(input.notes[1]!.data);
    expect(r.attachments[0]!.verdict).toBe("ok");
    expect(readZip(a)[0]!.name).toBe(SHARE_MANIFEST_PATH);
  });

  it("uses the created fields for the ZIP time, not the device time zone", () => {
    expect(shareDosDateTime("2026-12-08T23:59:59Z")).toEqual({
      date: ((2026 - 1980) << 9) | (12 << 5) | 8,
      time: (23 << 11) | (59 << 5) | 29,
    });
  });

  it("refuses input a reader would refuse", () => {
    const bad = [
      { ...input, created: "2026-12-08 10:00" },
      { ...input, notes: [{ ...input.notes[0]!, path: "../a.md" }] },
      { ...input, notes: [{ ...input.notes[0]!, path: "a.txt" }] },
      { ...input, notes: [input.notes[0]!, { ...input.notes[1]!, id: ID1 }] },
      { ...input, notes: [{ ...input.notes[0]!, id: ID2 }] },
      { ...input, notes: [input.notes[1]!] },
    ];
    for (const b of bad) expect(() => writeShareBundle(b)).toThrow(ShareWriteError);
  });

  it("never throws on random bytes", () => {
    let seed = 7;
    const rnd = (): number => (seed = (seed * 1103515245 + 12345) & 0x7fffffff);
    const good = writeShareBundle(input);
    for (let i = 0; i < 300; i++) {
      const b = Uint8Array.from(good);
      for (let k = 0; k < 1 + (rnd() % 4); k++) b[rnd() % b.length] = rnd() & 0xff;
      expect(() => openShareBundle(b)).not.toThrow();
      expect(() => openShareBundle(b.subarray(0, rnd() % b.length))).not.toThrow();
    }
  });

  it("names bundle files without the UI language", () => {
    expect(shareBundleFileName("2026-12-08T09:05:00Z")).toBe("postapad-share-20261208-0905.zip");
    expect(shareBundleFileName("2026-12-08T09:05:00Z", "주간 회의.md")).toBe("주간 회의.zip");
  });
});

describe("manifest", () => {
  it("keeps unknown keys when written again", () => {
    const text =
      '{"format":"postapad-share","version":1,"created":"c","generator":"g","later":{"a":1},' +
      `"notes":[{"id":"${ID1}","path":"a.md","size":1,"sha256":"${"0".repeat(64)}","title":"T"}]}`;
    const p = parseShareManifest(text);
    if (!p.ok) throw new Error(p.message);
    const again = JSON.parse(serializeShareManifest(p.manifest)) as Record<string, unknown>;
    expect(Object.keys(again)).toEqual([
      "format",
      "version",
      "created",
      "generator",
      "notes",
      "attachments",
      "vaultFiles",
      "later",
    ]);
    expect((again.notes as Record<string, unknown>[])[0]!.title).toBe("T");
  });
});

describe("import planning", () => {
  it("has no action that writes over a stored note", () => {
    const opened = openShareBundle(writeShareBundle(input2()));
    if (opened.status !== "ok" || opened.kind !== "bundle") throw new Error("not a bundle");
    const existing = new Map([[ID1, "f".repeat(64)]]);
    for (const choice of ["keep-both", "skip"] as const) {
      const plan = planShareImport(opened, existing, choice);
      expect(plan.notes.every((n) => n.id !== ID1 || n.action !== "import")).toBe(true);
    }
  });
});

function input2() {
  return {
    created: "2026-12-08T10:00:00Z",
    generator: "test",
    notes: [{ id: ID1, path: "a.md", data: noteBytes(ID1) }],
  };
}
