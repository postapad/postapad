// Golden corpus for the link convention (fixtures/links/manifest.json, contract in
// fixtures/README.md and docs/FORMAT.md 6.3). Test names use the full case id.
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import {
  findLinks,
  formatNoteLink,
  isOpenableUrl,
  parseNote,
  serializeNote,
  type NoteLink,
  type QuoteBlock,
  type UrlLink,
} from "../src/index";

const base = fileURLToPath(new URL("../../../fixtures/links/", import.meta.url));
const decoder = new TextDecoder("utf-8", { ignoreBOM: true, fatal: true });
const load = (rel: string): string => decoder.decode(new Uint8Array(readFileSync(join(base, rel))));

interface ScanCase {
  id: string;
  file: string;
  notes: (NoteLink & { raw: string })[];
  urls: (UrlLink & { raw: string })[];
  quotes: QuoteBlock[];
}
interface WriteCase {
  id: string;
  noteId: string;
  text?: string;
  anchor?: string;
  table: boolean;
  link: string;
}
const manifest = JSON.parse(readFileSync(join(base, "manifest.json"), "utf8")) as {
  scan: ScanCase[];
  writes: WriteCase[];
  openable: { id: string; url: string; openable: boolean }[];
};

/** Drops `raw`, which the corpus carries only for readers. */
const strip = <T extends { raw: string }>(xs: T[]): Omit<T, "raw">[] =>
  xs.map((x) => {
    const rest: Partial<T> = { ...x };
    delete rest.raw;
    return rest as Omit<T, "raw">;
  });

describe("links corpus: scan", () => {
  for (const c of manifest.scan) {
    it(`scan/${c.id}`, () => {
      const text = load(c.file);
      const note = parseNote(text);
      expect(serializeNote(note.source)).toBe(text);
      const s = findLinks(note.source.body);
      expect(s.notes).toEqual(strip(c.notes));
      expect(s.urls).toEqual(strip(c.urls));
      expect(s.quotes).toEqual(c.quotes);
    });
  }
});

const trimmed = (s: string | undefined): string | null => {
  const t = (s ?? "").replace(/\r\n|[\n\r]/g, " ").trim();
  return t === "" ? null : t;
};

describe("links corpus: writes", () => {
  for (const c of manifest.writes) {
    it(`writes/${c.id}`, () => {
      const link = formatNoteLink(c.noteId, { text: c.text, anchor: c.anchor, table: c.table });
      expect(link).toBe(c.link);
      // Reading the written link back gives the same target, anchor and text.
      const body = c.table ? `| h |\n| - |\n| ${link} |\n` : `x ${link} y\n`;
      expect(findLinks(body).notes).toMatchObject([
        {
          target: { kind: "id", id: c.noteId.toUpperCase() },
          anchor: trimmed(c.anchor),
          text: trimmed(c.text),
        },
      ]);
    });
  }
});

describe("links corpus: openable", () => {
  for (const c of manifest.openable) {
    it(`openable/${c.id}`, () => {
      expect(isOpenableUrl(c.url)).toBe(c.openable);
    });
  }
});
