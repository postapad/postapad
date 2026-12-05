// Format v1 contract tests over fixtures/format (FORMAT.md, fixtures/format/README.md).
// Reads files with Node fs, so it lives outside src/ under a test-only tsconfig.
import { readFileSync, readdirSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import {
  NOTE_KEYS,
  parseNote,
  serializeNote,
  updateMetadata,
  type LineEnding,
  type NoteKey,
} from "../src/index";

interface Expected {
  file: string;
  frontmatter: "none" | "valid" | "invalid";
  id: string | null;
  bom: boolean;
  lineEnding: "lf" | "crlf" | "cr";
  finalNewline: boolean;
  segments: { bom: number; open: number; yaml: number; close: number; body: number };
  unknownKeys: string[];
  invalidKeys: string[];
  readOnly: string | null;
  topics?: string[];
}

const dir = fileURLToPath(new URL("../../../fixtures/format/", import.meta.url));
const expected = JSON.parse(readFileSync(join(dir, "expected.json"), "utf8")) as {
  fixtures: Expected[];
};
// ignoreBOM: keep a BOM in the decoded text; fatal: fixtures must be valid UTF-8.
const decoder = new TextDecoder("utf-8", { ignoreBOM: true, fatal: true });
const encoder = new TextEncoder();

const ENDINGS: Record<Expected["lineEnding"], LineEnding> = { lf: "\n", crlf: "\r\n", cr: "\r" };

function load(file: string): { bytes: Uint8Array; text: string } {
  const bytes = new Uint8Array(readFileSync(join(dir, file)));
  return { bytes, text: decoder.decode(bytes) };
}

describe("fixtures/format", () => {
  it("expected.json lists every fixture file", () => {
    const files = readdirSync(dir)
      .filter((f) => f.endsWith(".md") && f !== "README.md")
      .sort();
    expect(expected.fixtures.map((f) => f.file).sort()).toEqual(files);
  });

  for (const fx of expected.fixtures) {
    describe(fx.file, () => {
      const { bytes, text } = load(fx.file);
      const note = parseNote(text);

      it("round-trips byte for byte", () => {
        const out = serializeNote(note.source);
        expect(out).toBe(text);
        expect(encoder.encode(out)).toEqual(bytes);
      });

      it("splits into the expected segments", () => {
        const fm = note.source.frontmatter;
        expect({
          bom: note.source.bom.length,
          open: fm?.open.length ?? 0,
          yaml: fm?.yaml.length ?? 0,
          close: fm?.close.length ?? 0,
          body: note.source.body.length,
        }).toEqual(fx.segments);
      });

      it("reads the expected metadata", () => {
        expect(note.metadata.state).toBe(fx.frontmatter);
        expect(note.id).toBe(fx.id);
        expect(note.source.bom !== "").toBe(fx.bom);
        expect(note.lineEnding).toBe(ENDINGS[fx.lineEnding]);
        expect(note.finalNewline).toBe(fx.finalNewline);
        expect(note.metadata.unknownKeys).toEqual(fx.unknownKeys);
        expect(note.metadata.invalidKeys).toEqual(fx.invalidKeys);
        expect(note.readOnly).toBe(fx.readOnly);
        if (fx.topics) expect(note.metadata.known.topics).toEqual(fx.topics);
      });

      it("set then remove of an absent key gives the file back", () => {
        if (
          note.readOnly ||
          note.metadata.state === "invalid" ||
          note.metadata.invalidKeys.includes("id")
        ) {
          expect(() => updateMetadata(text, { pinned: true })).toThrow();
          return;
        }
        const present = new Set(note.entries.map((e) => e.key));
        const values: Partial<Record<NoteKey, unknown>> = {
          title: "새 제목: test",
          topics: ["a", "b c"],
          color: "red",
          shape: "circle",
          code: "ts",
          pinned: true,
          archived: true,
          source: "x.txt",
        };
        for (const key of NOTE_KEYS) {
          if (present.has(key) || !(key in values)) continue;
          const edited = updateMetadata(text, { [key]: values[key] });
          const reparsed = parseNote(edited);
          expect(reparsed.source.body).toBe(note.source.body);
          expect(reparsed.source.bom).toBe(note.source.bom);
          expect(reparsed.metadata.known[key]).toEqual(values[key]);
          if (note.metadata.state === "valid") {
            expect(updateMetadata(edited, { [key]: null })).toBe(text);
          }
        }
      });
    });
  }
});
