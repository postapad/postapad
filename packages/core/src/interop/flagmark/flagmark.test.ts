import { describe, expect, it } from "vitest";
import { encodeUtf8 } from "../common";
import { flagmarkExporter, flagmarkImporter } from "./index";
import { flagmarkShaOfNote, parseFlagmarkHeader } from "./review";
import { splitNoteSource } from "../../format/parse";
import type { Ulid } from "../../format/types";

const ctx = (ids: string[]) => ({
  now: Date.UTC(2026, 11, 8),
  offsetMinutes: 540,
  newId: () => ids.shift() as Ulid,
});
const ID = "01JFD3Q8ZK7W2N5V9XGMRT4B91";
const review = (pdf = "a.pdf", sha = "0a1b2c3d"): string =>
  `# review: ${pdf} · Mina · sha256:${sha} · lineAlgo:1\n\n[1p]\n\nline 2\n\`\`\`\nquote\n\`\`\`\nok\n`;

describe("Flagmark header", () => {
  it("reads the header, with or without reviewer names", () => {
    expect(parseFlagmarkHeader(review("My file.pdf"))).toEqual({
      pdf: "My file.pdf",
      names: "Mina",
      sha: "0a1b2c3d",
      lineAlgo: 1,
    });
    expect(parseFlagmarkHeader("# review: x.pdf · sha256:ABCDEF01 · lineAlgo:2\r\nrest")?.sha).toBe(
      "abcdef01",
    );
  });
  it("rejects anything else", () => {
    for (const t of [
      "",
      "# review: x.pdf",
      "# Review: x.pdf · sha256:0a1b2c3d · lineAlgo:1",
      "﻿" + review(),
    ])
      expect(parseFlagmarkHeader(t)).toBeNull();
  });
});

describe("Flagmark import and export", () => {
  it("keeps the body byte for byte and exports it back unchanged (LF, CRLF, no final newline)", () => {
    for (const body of [review(), review().replace(/\n/gu, "\r\n"), review().trimEnd()]) {
      const { notes, report } = flagmarkImporter.convert(
        [{ path: "r.md", bytes: encodeUtf8(body) }],
        ctx([ID]),
      );
      expect(report.skipped).toEqual([]);
      const note = notes[0]!;
      expect(splitNoteSource(note.text).body).toBe(body);
      expect(flagmarkShaOfNote(note.text)).toBe("0a1b2c3d");
      const out = flagmarkExporter.export(
        [{ id: note.id, group: "", fileName: "r.md", text: note.text, attachments: [] }],
        { now: 0, offsetMinutes: 0 },
      );
      expect(out.files[0]!.bytes).toEqual(encodeUtf8(body));
      expect(out.lossy).toEqual({});
    }
  });
  it("skips files that are not reviews, not text or not UTF-8", () => {
    const { notes, report } = flagmarkImporter.convert(
      [
        { path: "a.md", bytes: encodeUtf8("# Notes\n") },
        { path: "b.png", bytes: new Uint8Array([1]) },
        { path: "c.md", bytes: new Uint8Array([0xff, 0xfe]) },
      ],
      ctx([ID]),
    );
    expect(notes).toEqual([]);
    expect(report.skipped.map((s) => s.reason)).toEqual([
      "not-a-review",
      "unsupported-type",
      "invalid-utf8",
    ]);
  });
  it("never throws on random input", () => {
    let seed = 7;
    for (let i = 0; i < 200; i++) {
      const bytes = new Uint8Array(40).map(
        () => (seed = (seed * 1103515245 + 12345) & 0x7fffffff) & 0xff,
      );
      expect(() => flagmarkImporter.convert([{ path: "x.md", bytes }], ctx([ID]))).not.toThrow();
    }
  });
});
