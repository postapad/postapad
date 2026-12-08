import { describe, expect, it } from "vitest";
import type { DateTimeString, Ulid } from "../format/types";
import {
  buildNoteText,
  decodeUtf8,
  encodeUtf8,
  extraKey,
  importDate,
  importGroupName,
} from "./common";
import { IMPORTERS, EXPORTERS, InteropNotImplementedError } from "./index";

const NOW = Date.parse("2026-12-08T01:00:00Z");

describe("importGroupName", () => {
  it("names the group by app and local date", () => {
    expect(importDate(NOW, 540)).toBe("2026-12-08");
    expect(importDate(NOW, -120)).toBe("2026-12-07");
    expect(importGroupName("keep", NOW, 540, [])).toBe("Imported/Google Keep 2026-12-08");
  });
  it("adds a suffix when the group exists (collision rule)", () => {
    const existing = ["imported/google keep 2026-12-08/sub", "Imported/Google Keep 2026-12-08 (2)"];
    expect(importGroupName("keep", NOW, 540, existing)).toBe("Imported/Google Keep 2026-12-08 (3)");
    expect(importGroupName("enex", NOW, 540, existing)).toBe("Imported/Evernote 2026-12-08");
  });
});

describe("extraKey", () => {
  it("slugs field names and keeps keys unique", () => {
    const used = new Set<string>();
    expect(extraKey("notion", "Due Date", used)).toBe("notion-due-date");
    expect(extraKey("notion", "due  date!", used)).toBe("notion-due-date-2");
    expect(extraKey("notion", "상태", used)).toBe("notion-상태");
    expect(extraKey("keep", "???", used)).toBe("keep-field");
  });
});

describe("buildNoteText", () => {
  const meta = {
    id: "01JFD3Q8ZK7W2N5V9XGMRT4B01" as Ulid,
    created: "2026-12-08T10:00:00+09:00" as DateTimeString,
    updated: "2026-12-08T10:00:00+09:00" as DateTimeString,
  };
  it("puts extra keys before postapad, quoted per the writing rules", () => {
    expect(
      buildNoteText(
        { ...meta, title: "A", color: "yellow" },
        [
          { key: "keep-color", value: "BROWN" },
          { key: "notion-done", value: false },
          { key: "notion-points", value: "12" },
          { key: "notion-people", value: ["Mina", "a, b"] },
        ],
        "body",
      ),
    ).toBe(
      "---\nid: 01JFD3Q8ZK7W2N5V9XGMRT4B01\ncreated: 2026-12-08T10:00:00+09:00\n" +
        'updated: 2026-12-08T10:00:00+09:00\ntitle: A\nkeep-color: BROWN\nnotion-done: false\nnotion-points: "12"\n' +
        'notion-people: [Mina, "a, b"]\npostapad: 1\n---\nbody',
    );
  });
});

describe("UTF-8", () => {
  it("round-trips text with a BOM, Hangul and astral characters", () => {
    const s = "﻿a 한글 😀 é";
    const b = encodeUtf8(s);
    expect(decodeUtf8(b)).toBe(s);
  });
  it("rejects invalid sequences", () => {
    for (const bad of [
      [0xc0, 0x80],
      [0xed, 0xa0, 0x80],
      [0xf4, 0x90, 0x80, 0x80],
      [0xe2, 0x82],
      [0xff],
    ]) {
      expect(decodeUtf8(Uint8Array.from(bad))).toBeNull();
    }
  });
  it("writes a lone surrogate as U+FFFD", () => {
    expect(decodeUtf8(encodeUtf8("a\uD800b"))).toBe("a�b");
  });
});

describe("registry", () => {
  it("lists every app and throws a typed error from stubs", () => {
    expect(Object.keys(IMPORTERS).sort()).toEqual([
      "enex",
      "flagmark",
      "keep",
      "markdown",
      "notion",
      "obsidian",
    ]);
    expect(Object.keys(EXPORTERS).sort()).toEqual(["enex", "flagmark", "obsidian"]);
    for (const imp of Object.values(IMPORTERS)) {
      if (imp.implemented) continue;
      expect(() => imp.convert([], { now: NOW, offsetMinutes: 0, newId: () => meta01() })).toThrow(
        InteropNotImplementedError,
      );
    }
  });
});

function meta01(): Ulid {
  return "01JFD3Q8ZK7W2N5V9XGMRT4B01" as Ulid;
}
