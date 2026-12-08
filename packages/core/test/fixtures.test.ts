// Golden format corpus (fixtures/format/manifest.json, contract in fixtures/README.md).
// Test names use the full case id (`<section>/<id>`). Reads files with Node fs, so it
// lives outside src/ under a test-only tsconfig.
import { readFileSync, readdirSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import {
  MetadataEditError,
  PARSER_VERSION,
  fileNameFor,
  resolveCollision,
  sanitizeTitle,
  type FilenameStrategy,
  NOTE_KEYS,
  adoptNote,
  createNoteText,
  formatYamlString,
  deriveTitle,
  displayTitle,
  findCheckboxes,
  findDatedLines,
  findLabelMatches,
  findLabels,
  markdownBody,
  noteAiChatId,
  noteLabelSet,
  noteLocalLabels,
  parseNote,
  removeMetadataKey,
  renameNoteLabel,
  resolveNoteLabel,
  toggleNoteCheckbox,
  unresolveNoteLabel,
  serializeNote,
  setLineDate,
  setMetadataValue,
  toggleCheckbox,
  updateMetadata,
  type KnownMetadata,
  type LineEnding,
  type NewNoteMetadata,
  type NoteKey,
  type Ulid,
} from "../src/index";

const base = fileURLToPath(new URL("../../../fixtures/format/", import.meta.url));
// eslint-disable-next-line @typescript-eslint/no-unnecessary-type-parameters -- the caller names the fixture's shape
const readJson = <T>(rel: string): T => JSON.parse(readFileSync(join(base, rel), "utf8")) as T;
// ignoreBOM: keep a BOM in the decoded text; fatal: corpus files must be valid UTF-8.
const decoder = new TextDecoder("utf-8", { ignoreBOM: true, fatal: true });
const encoder = new TextEncoder();

function load(rel: string): { bytes: Uint8Array; text: string } {
  const bytes = new Uint8Array(readFileSync(join(base, rel)));
  return { bytes, text: decoder.decode(bytes) };
}

interface ParseExpectation {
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
  localLabels?: string[];
  aiChat?: string | null;
  displayTitle: string;
  labels?: { name: string; resolved: boolean }[];
  checkboxes?: { checked: boolean }[];
}

type Op =
  | { op: "set"; key: NoteKey; value: unknown }
  | { op: "remove"; key: NoteKey }
  | { op: "adopt"; id: string; created: string; updated: string }
  | { op: "create"; meta: Record<string, unknown>; body: string }
  | { op: "renameLabel"; from: string; to: string }
  | { op: "toggleCheckbox" | "resolveLabel" | "unresolveLabel"; index: number; at?: string };

interface EditCase {
  id: string;
  input: string | null;
  ops: Op[];
  output?: string;
  error?: string;
}

interface ScalarCase {
  id: string;
  context: "string" | "topic";
  value: string;
  yaml: string;
}

interface SanitizeCase {
  id: string;
  title: string;
  stem: string;
}

interface FilenameCase {
  id: string;
  strategy: FilenameStrategy;
  input?: string;
  meta?: { title: string; id: string; created: string };
  name: string;
}

interface CollisionCase {
  id: string;
  name: string;
  existing: string[];
  own?: string;
  result: string;
}

interface Manifest {
  parse: string[];
  edits: EditCase[];
  yamlScalars: ScalarCase[];
  sanitize: SanitizeCase[];
  filenames: FilenameCase[];
  collisions: CollisionCase[];
  stamps: {
    reads: {
      id: string;
      input: string;
      checkboxes: { checked: boolean; resolvedAt: string | null }[];
      labels: { name: string; resolved: boolean; resolvedAt: string | null }[];
    }[];
    edits: { id: string; input: string; ops: Op[]; output: string }[];
    titles: { id: string; body: string; title: string }[];
  };
  dates: {
    labelSet: string[];
    reads: {
      id: string;
      body: string;
      lines: { line: number; start: string | null; due: string | null }[];
    }[];
    keys: { id: string; text: string; start: string | null; due: string | null }[];
    keyEdits: { id: string; text: string; ops: Op[]; output: string }[];
    edits: { id: string; body: string; ops: DateOp[]; output: string }[];
    titles: { id: string; body: string; title: string }[];
  };
}

type DateOp =
  | { op: "setDue" | "setStart"; line: number; time: string | null }
  | { op: "toggleCheckbox"; index: number; at?: string; doneAt?: string };

const manifest = readJson<Manifest>("manifest.json");
const ENDINGS: Record<ParseExpectation["lineEnding"], LineEnding> = {
  lf: "\n",
  crlf: "\r\n",
  cr: "\r",
};

describe("parse", () => {
  for (const expectationsFile of manifest.parse) {
    const dir = dirname(expectationsFile);
    const { fixtures, labelSet } = readJson<{ fixtures: ParseExpectation[]; labelSet: string[] }>(
      expectationsFile,
    );
    for (const fx of fixtures) {
      const rel = dir === "." ? fx.file : `${dir}/${fx.file}`;
      it(`parse/${rel.replace(/\.md$/, "")}`, () => {
        const { bytes, text } = load(rel);
        const note = parseNote(text);
        const out = serializeNote(note.source);
        expect(out).toBe(text);
        expect(encoder.encode(out)).toEqual(bytes);
        const fm = note.source.frontmatter;
        expect({
          bom: note.source.bom.length,
          open: fm?.open.length ?? 0,
          yaml: fm?.yaml.length ?? 0,
          close: fm?.close.length ?? 0,
          body: note.source.body.length,
        }).toEqual(fx.segments);
        expect(note.metadata.state).toBe(fx.frontmatter);
        expect(note.id).toBe(fx.id);
        expect(note.source.bom !== "").toBe(fx.bom);
        expect(note.lineEnding).toBe(ENDINGS[fx.lineEnding]);
        expect(note.finalNewline).toBe(fx.finalNewline);
        expect(note.metadata.unknownKeys).toEqual(fx.unknownKeys);
        expect(note.metadata.invalidKeys).toEqual(fx.invalidKeys);
        expect(note.readOnly).toBe(fx.readOnly);
        if (fx.topics) expect(note.metadata.known.topics).toEqual(fx.topics);
        if (fx.aiChat !== undefined) expect(noteAiChatId(note.metadata.known)).toBe(fx.aiChat);
        expect(displayTitle(note)).toBe(fx.displayTitle);
        if (fx.localLabels) expect(noteLocalLabels(note.metadata.known)).toEqual(fx.localLabels);
        if (fx.labels) {
          // The note's label set: the vault's plus its local labels (FORMAT.md 6.2).
          const set = noteLabelSet(note.metadata.known, labelSet);
          const labels = findLabels(markdownBody(note), set).map((l) => ({
            name: l.name,
            resolved: l.resolved,
          }));
          expect(labels).toEqual(fx.labels);
        }
        if (fx.checkboxes) {
          const boxes = findCheckboxes(markdownBody(note)).map((c) => ({ checked: c.checked }));
          expect(boxes).toEqual(fx.checkboxes);
        }
      });
    }
  }
});

describe("round trip of every corpus .md file", () => {
  const files = [
    ...readdirSync(base).filter((f) => f.endsWith(".md") && f !== "README.md"),
    ...readdirSync(join(base, "edit"))
      .filter((f) => f.endsWith(".md"))
      .map((f) => `edit/${f}`),
  ];
  for (const rel of files) {
    it(`roundtrip/${rel.replace(/\.md$/, "")}`, () => {
      const { bytes, text } = load(rel);
      expect(encoder.encode(serializeNote(parseNote(text).source))).toEqual(bytes);
    });
  }
});

const labelSet = readJson<{ labelSet: string[] }>("expected.json").labelSet;

function applyOp(text: string | null, op: Op): string {
  switch (op.op) {
    case "toggleCheckbox":
      return toggleNoteCheckbox(text ?? "", op.index, op.at, labelSet);
    case "resolveLabel":
      return resolveNoteLabel(text ?? "", labelSet, op.index, op.at);
    case "unresolveLabel":
      return unresolveNoteLabel(text ?? "", labelSet, op.index);
    case "renameLabel":
      return renameNoteLabel(text ?? "", op.from, op.to).text;
    case "create":
      return createNoteText(op.meta as unknown as NewNoteMetadata, op.body);
    case "adopt":
      return adoptNote(text ?? "", {
        id: op.id as Ulid,
        created: op.created,
        updated: op.updated,
      });
    case "set":
      return setMetadataValue(text ?? "", op.key, op.value as KnownMetadata[NoteKey]);
    case "remove":
      return removeMetadataKey(text ?? "", op.key);
  }
}

describe("edits", () => {
  for (const c of manifest.edits) {
    const name = `edits/${c.id}`;
    it(name, () => {
      let text: string | null = c.input === null ? null : load(c.input).text;
      if (c.error !== undefined) {
        let reason: string | undefined;
        try {
          for (const op of c.ops) text = applyOp(text, op);
        } catch (e) {
          if (!(e instanceof MetadataEditError)) throw e;
          reason = e.reason;
        }
        expect(reason).toBe(c.error);
        return;
      }
      for (const op of c.ops) text = applyOp(text, op);
      const expected = load(c.output!);
      expect(text).toBe(expected.text);
      expect(encoder.encode(text!)).toEqual(expected.bytes);
    });
  }
});

describe("stamps", () => {
  for (const c of manifest.stamps.reads) {
    it(`stamps/reads/${c.id}`, () => {
      const body = markdownBody(parseNote(load(c.input).text));
      expect(
        findCheckboxes(body).map((x) => ({ checked: x.checked, resolvedAt: x.resolvedAt })),
      ).toEqual(c.checkboxes);
      expect(
        findLabelMatches(body, labelSet).map((x) => ({
          name: x.name,
          resolved: x.resolved,
          resolvedAt: x.resolvedAt,
        })),
      ).toEqual(c.labels);
    });
  }
  for (const c of manifest.stamps.edits) {
    it(`stamps/edits/${c.id}`, () => {
      let text = load(c.input).text;
      for (const op of c.ops) text = applyOp(text, op);
      expect(text).toBe(load(c.output).text);
    });
  }
  for (const c of manifest.stamps.titles) {
    it(`stamps/titles/${c.id}`, () => {
      expect(deriveTitle(c.body)).toBe(c.title);
    });
  }
});

describe("dates", () => {
  const dates = manifest.dates;
  for (const c of dates.reads) {
    it(`dates/reads/${c.id}`, () => {
      expect(
        findDatedLines(c.body).map((d) => ({
          line: d.line,
          start: d.start?.time ?? null,
          due: d.due?.time ?? null,
        })),
      ).toEqual(c.lines);
    });
  }
  for (const c of dates.keys) {
    it(`dates/keys/${c.id}`, () => {
      const known = parseNote(c.text).metadata.known;
      expect({ start: known.start ?? null, due: known.due ?? null }).toEqual({
        start: c.start,
        due: c.due,
      });
    });
  }
  for (const c of dates.keyEdits) {
    it(`dates/keyEdits/${c.id}`, () => {
      let text = c.text;
      for (const op of c.ops) text = applyOp(text, op);
      expect(text).toBe(c.output);
    });
  }
  for (const c of dates.edits) {
    it(`dates/edits/${c.id}`, () => {
      let body = c.body;
      for (const op of c.ops) {
        if (op.op === "toggleCheckbox") {
          body = toggleCheckbox(body, op.index, op.at, dates.labelSet, op.doneAt);
        } else {
          const kind = op.op === "setDue" ? "due" : "start";
          body = setLineDate(body, op.line, kind, op.time, dates.labelSet);
        }
      }
      expect(body).toBe(c.output);
    });
  }
  for (const c of dates.titles) {
    it(`dates/titles/${c.id}`, () => {
      expect(deriveTitle(c.body)).toBe(c.title);
    });
  }
});

describe("yamlScalars", () => {
  for (const c of manifest.yamlScalars) {
    it(`yamlScalars/${c.id}`, () => {
      const flow = c.context === "topic";
      expect(formatYamlString(c.value, flow)).toBe(c.yaml);
      // And it reads back as the same string.
      const yaml = flow ? `topics: [${c.yaml}]` : `title: ${c.yaml}`;
      const note = parseNote(`---\n${yaml}\n---\n`);
      if (flow) expect(note.metadata.known.topics).toEqual([c.value.trim()].filter(Boolean));
      else expect(note.metadata.known.title).toBe(c.value);
    });
  }
});

describe("sanitize", () => {
  for (const c of manifest.sanitize) {
    it(`sanitize/${c.id}`, () => {
      expect(sanitizeTitle(c.title)).toBe(c.stem);
    });
  }
});

describe("filenames", () => {
  for (const c of manifest.filenames) {
    it(`filenames/${c.id}`, () => {
      if (c.input !== undefined) {
        const note = parseNote(load(c.input).text);
        expect(
          fileNameFor(
            {
              title: displayTitle(note),
              id: note.metadata.known.id ?? "",
              created: note.metadata.known.created,
            },
            c.strategy,
          ),
        ).toBe(c.name);
      } else {
        const m = c.meta!;
        expect(fileNameFor(m, c.strategy)).toBe(c.name);
      }
    });
  }
});

describe("collisions", () => {
  for (const c of manifest.collisions) {
    it(`collisions/${c.id}`, () => {
      expect(resolveCollision(c.name, c.existing, c.own)).toBe(c.result);
    });
  }
});

describe("set then remove of an absent key gives the parse fixture back", () => {
  const { fixtures } = readJson<{ fixtures: ParseExpectation[] }>("expected.json");
  const values: Partial<Record<NoteKey, unknown>> = {
    title: "새 제목: test",
    topics: ["a", "b c"],
    color: "red",
    shape: "circle",
    code: "ts",
    pinned: true,
    archived: true,
    source: "x.txt",
    "ai-chat": "01JFE3A4B5C6D7E8F9G0H1J2K4",
  };
  for (const fx of fixtures) {
    it(`setremove/${fx.file.replace(/\.md$/, "")}`, () => {
      const { text } = load(fx.file);
      const note = parseNote(text);
      if (
        note.readOnly ||
        note.metadata.state === "invalid" ||
        note.metadata.invalidKeys.includes("id")
      ) {
        expect(() => updateMetadata(text, { pinned: true })).toThrow(MetadataEditError);
        return;
      }
      const present = new Set(note.entries.map((e) => e.key));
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
  }
});

describe("twins", () => {
  it("the parser version equals the Rust twin's", () => {
    const rs = readFileSync(
      fileURLToPath(
        new URL("../../../crates/postapad-core/src/format/constants.rs", import.meta.url),
      ),
      "utf8",
    );
    expect(/pub const PARSER_VERSION: u32 = (\d+);/.exec(rs)?.[1]).toBe(String(PARSER_VERSION));
  });
});
