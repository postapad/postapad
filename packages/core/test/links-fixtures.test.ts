// Golden corpus for the link convention (fixtures/links/manifest.json, contract in
// fixtures/README.md and docs/FORMAT.md 6.3). Test names use the full case id.
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import {
  createBacklinkIndex,
  createFlattenVault,
  deriveTitle,
  findEmbeds,
  findLinks,
  flattenBody,
  markdownBody,
  formatEmbed,
  formatNoteLink,
  isOpenableUrl,
  parseNote,
  serializeNote,
  type Embed,
  type FlattenNote,
  type LinkSource,
  type NoteEmbed,
  type NoteLink,
  type NoteLinkTarget,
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
  embeds: (Embed & { raw: string })[];
}
interface EmbedWriteCase {
  id: string;
  name: string;
  embed: string;
}
interface NoteEmbedCases {
  scan: {
    id: string;
    body: string;
    noteEmbeds: (NoteEmbed & { raw: string })[];
    embeds: (Embed & { raw: string })[];
  }[];
  attachmentWrites: EmbedWriteCase[];
  titles: { id: string; body: string; title: string }[];
  flatten: { id: string; notes: (FlattenNote & { key: string })[]; root: string; output: string }[];
}
interface WriteCase {
  id: string;
  noteId: string;
  text?: string;
  anchor?: string;
  table: boolean;
  link: string;
}
interface ResolveCase {
  id: string;
  notes: { key: string; id: string | null; title: string; trashed: boolean; body: string }[];
  resolve: { target: NoteLinkTarget; state: string; keys: string[] }[];
  backlinks: { key: string; links: { source: string; from: number }[] }[];
  broken: { source: string; from: number; state: string }[];
}
const manifest = JSON.parse(readFileSync(join(base, "manifest.json"), "utf8")) as {
  scan: ScanCase[];
  writes: WriteCase[];
  embedWrites: EmbedWriteCase[];
  resolve: ResolveCase[];
  openable: { id: string; url: string; openable: boolean }[];
  noteEmbeds: NoteEmbedCases;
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
      const s = findLinks(markdownBody(note));
      expect(s.notes).toEqual(strip(c.notes));
      expect(s.urls).toEqual(strip(c.urls));
      expect(s.quotes).toEqual(c.quotes);
      expect(s.embeds).toEqual(strip(c.embeds));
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

describe("links corpus: embed writes", () => {
  for (const c of manifest.embedWrites) {
    it(`embedWrites/${c.id}`, () => {
      const embed = formatEmbed(c.name);
      expect(embed).toBe(c.embed);
      // Alone on a line, the written embed reads back as a block embed of the same name.
      expect(findEmbeds(`x\n${embed}\r\ny`)).toEqual([
        { from: 2, to: 2 + embed.length, name: c.name, block: true },
      ]);
    });
  }
});

describe("links corpus: resolve", () => {
  for (const c of manifest.resolve) {
    it(`resolve/${c.id}`, () => {
      const ix = createBacklinkIndex(
        c.notes.map((n) => ({
          key: n.key,
          id: n.id as LinkSource["id"],
          title: n.title,
          trashed: n.trashed,
          links: findLinks(n.body).notes,
        })),
      );
      for (const r of c.resolve)
        expect(ix.resolve(r.target)).toEqual({ state: r.state, keys: r.keys });
      const expected = new Map(c.backlinks.map((b) => [b.key, b.links]));
      for (const n of c.notes)
        expect(ix.backlinks(n.key).map((b) => ({ source: b.source, from: b.link.from }))).toEqual(
          expected.get(n.key) ?? [],
        );
      expect(
        ix.broken().map((b) => ({ source: b.source, from: b.link.from, state: b.state })),
      ).toEqual(c.broken);
      for (const n of c.notes)
        expect(
          ix.brokenFrom(n.key).map((b) => ({ source: n.key, from: b.link.from, state: b.state })),
        ).toEqual(c.broken.filter((b) => b.source === n.key));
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

describe("links corpus: note embeds", () => {
  const ne = manifest.noteEmbeds;
  for (const c of ne.scan) {
    it(`noteEmbeds/scan/${c.id}`, () => {
      const s = findLinks(c.body);
      expect(s.noteEmbeds).toEqual(strip(c.noteEmbeds));
      expect(s.embeds).toEqual(strip(c.embeds));
      // A note embed is not one of the note's links.
      for (const e of s.noteEmbeds)
        expect(s.notes.some((n) => n.from >= e.from && n.from < e.to)).toBe(false);
    });
  }
  for (const c of ne.attachmentWrites) {
    it(`noteEmbeds/attachmentWrites/${c.id}`, () => {
      const embed = formatEmbed(c.name);
      expect(embed).toBe(c.embed);
      // It reads back as an attachment embed of the same name, never as a note embed.
      const s = findLinks(`x
${embed}
y`);
      expect(s.noteEmbeds).toEqual([]);
      expect(s.embeds).toEqual([{ from: 2, to: 2 + embed.length, name: c.name, block: true }]);
    });
  }
  for (const c of ne.titles) {
    it(`noteEmbeds/titles/${c.id}`, () => {
      expect(deriveTitle(c.body)).toBe(c.title);
    });
  }
  for (const c of ne.flatten) {
    it(`noteEmbeds/flatten/${c.id}`, () => {
      const notes: FlattenNote[] = c.notes.map((n) => ({
        key: n.key,
        id: n.id,
        trashed: n.trashed,
        code: n.code,
        body: n.body,
      }));
      const vault = createFlattenVault(notes);
      expect(flattenBody(c.root, vault)).toBe(c.output);
      // Flattening is pure: the stored bodies are untouched.
      expect(notes.map((n) => n.body)).toEqual(c.notes.map((n) => n.body));
    });
  }
});
