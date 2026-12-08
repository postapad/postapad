// Import/export converters against the hand-written corpus in fixtures/interop/ (contract: docs/IMPORT-EXPORT.md,
// layout: fixtures/interop/README.md). The shape checks always run; a case runs its converter only once that
// converter is implemented (a stub is listed as a todo).
import { readdirSync, readFileSync, statSync } from "node:fs";
import { join, relative } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import {
  EXPORTERS,
  IMPORTERS,
  isUlid,
  parseNote,
  serializeNote,
  type ConvertResult,
  type ExportApp,
  type InteropApp,
  type SourceFile,
  type Ulid,
} from "../src/index";

const base = fileURLToPath(new URL("../../../fixtures/interop/", import.meta.url));
const bytes = (rel: string): Uint8Array => new Uint8Array(readFileSync(join(base, rel)));
const text = (rel: string): string => readFileSync(join(base, rel), "utf8");

interface ExpectedAttachment {
  name: string;
  sourcePath: string;
  file: string;
}
interface ExpectedNote {
  id: string;
  sourcePath: string;
  group: string;
  trashed: boolean;
  text: string;
  attachments: ExpectedAttachment[];
}
interface ImportCase {
  id: string;
  app: InteropApp;
  purpose: string;
  input: string;
  lastModified: Record<string, number>;
  ids: string[];
  options?: { notionDueColumn?: string | null };
  notes: ExpectedNote[];
  lossy: Record<string, number>;
  skipped: { path: string; reason: string }[];
  fields: { noteId: string; key: string; value: string }[];
}
interface ExportCase {
  id: string;
  app: ExportApp;
  purpose: string;
  notes: {
    id: string;
    group: string;
    fileName: string;
    file: string;
    attachments: { name: string; file: string }[];
  }[];
  files: { path: string; file: string }[];
  lossy: Record<string, number>;
  roundTrip: boolean;
}
interface Manifest {
  version: number;
  context: { now: number; offsetMinutes: number };
  imports: ImportCase[];
  exports: ExportCase[];
}

const manifest = JSON.parse(text("manifest.json")) as Manifest;

/** Every file below `dir` (relative to fixtures/interop/), as `/` paths relative to `dir`, in UTF-16 order. */
function listFiles(dir: string): string[] {
  const root = join(base, dir);
  const out: string[] = [];
  const walk = (abs: string): void => {
    for (const name of readdirSync(abs)) {
      const p = join(abs, name);
      if (statSync(p).isDirectory()) walk(p);
      else out.push(relative(root, p).split("\\").join("/"));
    }
  };
  walk(root);
  return out.sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));
}

function sourceFiles(c: ImportCase): SourceFile[] {
  return listFiles(c.input).map((path) => {
    const lm = c.lastModified[path];
    return lm === undefined
      ? { path, bytes: bytes(`${c.input}/${path}`) }
      : { path, bytes: bytes(`${c.input}/${path}`), lastModified: lm };
  });
}

function idSource(ids: readonly string[]): () => Ulid {
  let n = 0;
  return () => {
    const id = ids[n++];
    if (id === undefined) throw new Error("the converter asked for more ids than the case lists");
    return id as Ulid;
  };
}

function checkNoteText(t: string, id: string): void {
  const note = parseNote(t);
  expect(serializeNote(note.source)).toBe(t);
  expect(note.id?.toUpperCase()).toBe(id);
  expect(note.metadata.state).toBe("valid");
}

describe("interop corpus shape", () => {
  it("has a version and a context", () => {
    expect(manifest.version).toBe(1);
    expect(Number.isInteger(manifest.context.now)).toBe(true);
    expect(Number.isInteger(manifest.context.offsetMinutes)).toBe(true);
  });

  const caseIds = [...manifest.imports, ...manifest.exports].map((c) => c.id);
  it("has unique case ids", () => {
    expect(new Set(caseIds).size).toBe(caseIds.length);
  });

  for (const c of manifest.imports) {
    it(`imports/${c.id}: listed files exist and expected notes are valid`, () => {
      expect(Object.keys(IMPORTERS)).toContain(c.app);
      const inputs = new Set(listFiles(c.input));
      for (const p of Object.keys(c.lastModified)) expect(inputs).toContain(p);
      for (const s of c.skipped) expect(inputs).toContain(s.path);
      for (const id of c.ids) expect(isUlid(id) && id === id.toUpperCase()).toBe(true);
      const seen = new Set<string>();
      for (const n of c.notes) {
        expect(seen.has(n.id)).toBe(false);
        seen.add(n.id);
        checkNoteText(text(n.text), n.id);
        if (!n.text.startsWith(`${c.input}/`)) expect(c.ids).toContain(n.id);
        for (const a of n.attachments) statSync(join(base, a.file));
      }
      for (const f of c.fields) expect(seen).toContain(f.noteId);
    });
  }

  for (const c of manifest.exports) {
    it(`exports/${c.id}: listed files exist and input notes are valid`, () => {
      expect(Object.keys(EXPORTERS)).toContain(c.app);
      for (const n of c.notes) {
        checkNoteText(text(n.file), n.id);
        for (const a of n.attachments) statSync(join(base, a.file));
      }
      for (const f of c.files) statSync(join(base, f.file));
    });
  }

  it("has no orphaned expected file", () => {
    const used = new Set<string>();
    for (const c of manifest.imports) {
      for (const n of c.notes) {
        used.add(n.text);
        for (const a of n.attachments) used.add(a.file);
      }
    }
    for (const c of manifest.exports) for (const f of c.files) used.add(f.file);
    const dirs = new Set<string>();
    for (const u of used) {
      const at = u.indexOf("/expected/");
      if (at !== -1) dirs.add(u.slice(0, at + "/expected".length));
    }
    for (const d of dirs) for (const f of listFiles(d)) expect(used).toContain(`${d}/${f}`);
  });
});

function checkImport(c: ImportCase, result: ConvertResult): void {
  expect(result.notes.map((n) => n.id)).toEqual(c.notes.map((n) => n.id));
  result.notes.forEach((got, i) => {
    const want = c.notes[i];
    if (want === undefined) return;
    expect({ sourcePath: got.sourcePath, group: got.group, trashed: got.trashed }).toEqual({
      sourcePath: want.sourcePath,
      group: want.group,
      trashed: want.trashed,
    });
    expect(got.text).toBe(text(want.text));
    expect(got.attachments.map((a) => [a.name, a.sourcePath])).toEqual(
      want.attachments.map((a) => [a.name, a.sourcePath]),
    );
    got.attachments.forEach((a, k) => {
      const file = want.attachments[k]?.file;
      if (file !== undefined) expect(a.bytes).toEqual(bytes(file));
    });
  });
  expect(result.report.lossy).toEqual(c.lossy);
  expect(result.report.skipped).toEqual(c.skipped);
  expect(result.report.fields).toEqual(c.fields);
}

describe("interop imports", () => {
  for (const c of manifest.imports) {
    const importer = IMPORTERS[c.app];
    if (!importer.implemented) {
      it.todo(`imports/${c.id} (${c.app} converter not implemented yet)`);
      continue;
    }
    it(`imports/${c.id}`, () => {
      const result = importer.convert(sourceFiles(c), {
        now: manifest.context.now,
        offsetMinutes: manifest.context.offsetMinutes,
        newId: idSource(c.ids),
        ...(c.options ?? {}),
      });
      checkImport(c, result);
    });
  }
});

describe("interop exports", () => {
  for (const c of manifest.exports) {
    const exporter = EXPORTERS[c.app];
    if (!exporter.implemented) {
      it.todo(`exports/${c.id} (${c.app} exporter not implemented yet)`);
      continue;
    }
    const notes = c.notes.map((n) => ({
      id: n.id as Ulid,
      group: n.group,
      fileName: n.fileName,
      text: text(n.file),
      attachments: n.attachments.map((a) => ({ name: a.name, bytes: bytes(a.file) })),
    }));
    const ctx = { now: manifest.context.now, offsetMinutes: manifest.context.offsetMinutes };
    it(`exports/${c.id}`, () => {
      const result = exporter.export(notes, ctx);
      expect(result.files.map((f) => f.path)).toEqual(c.files.map((f) => f.path));
      result.files.forEach((f, i) => {
        const file = c.files[i]?.file;
        if (file !== undefined) expect(f.bytes).toEqual(bytes(file));
      });
      expect(result.lossy).toEqual(c.lossy);
    });
    if (c.roundTrip && c.app === "obsidian" && IMPORTERS.obsidian.implemented) {
      it(`exports/${c.id}: re-import gives the notes back`, () => {
        const files = exporter
          .export(notes, ctx)
          .files.map((f) => ({ path: f.path, bytes: f.bytes }));
        const back = IMPORTERS.obsidian.convert(files, { ...ctx, newId: idSource([]) });
        expect(back.notes.map((n) => [n.id, n.group, n.text])).toEqual(
          notes.map((n) => [n.id, n.group, n.text]),
        );
        expect(back.notes.map((n) => n.attachments.map((a) => [a.name, a.bytes]))).toEqual(
          notes.map((n) => n.attachments.map((a) => [a.name, a.bytes])),
        );
      });
    }
  }
});
