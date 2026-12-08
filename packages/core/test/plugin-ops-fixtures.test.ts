// Golden corpus for plugin items and guarded item operations (fixtures/plugin-ops/cases.json, contract
// in fixtures/plugin-ops/README.md and docs/PLUGINS.md 6). The Rust twin runs the same cases.
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import {
  applyItemOps,
  itemFingerprint,
  noteItems,
  noteKeyValues,
  parseNote,
  splitLines,
  type ItemOp,
} from "../src/index";

interface ItemCase {
  id: string;
  text: string;
  labelSet: string[];
  items: Record<string, unknown>[];
}
interface ApplyCase {
  id: string;
  text: string;
  labelSet: string[];
  at?: string;
  ops: Record<string, unknown>[];
  output?: string;
  status?: string;
  reason?: string;
  op?: number;
}
interface Corpus {
  noteId: string;
  fingerprints: { id: string; line: number; text: string; fp: string }[];
  items: ItemCase[];
  apply: ApplyCase[];
  keys: { id: string; text: string; keys: Record<string, string | number | boolean> }[];
}

const corpus = JSON.parse(
  readFileSync(
    fileURLToPath(new URL("../../../fixtures/plugin-ops/cases.json", import.meta.url)),
    "utf8",
  ),
) as Corpus;
const { noteId } = corpus;

const bodyLine = (text: string, line: number): string =>
  splitLines(parseNote(text).source.body)[line]?.text ?? "";

/** Turns a fixture op (lines instead of fingerprints) into a plugin op. */
function toOp(text: string, raw: Record<string, unknown>): ItemOp {
  const { line, staleLine, ...rest } = raw as {
    line?: number;
    staleLine?: { line: number; text: string };
  } & Record<string, unknown>;
  let fp: string | null = null;
  if (line !== undefined) fp = itemFingerprint(noteId, line, bodyLine(text, line));
  if (staleLine) fp = itemFingerprint(noteId, staleLine.line, staleLine.text);
  if (fp === null) return rest as unknown as ItemOp;
  return (rest.op === "setDates" ? { ...rest, target: fp } : { ...rest, fp }) as unknown as ItemOp;
}

describe("plugin-ops corpus", () => {
  for (const c of corpus.fingerprints) {
    it(`fingerprints/${c.id}`, () => {
      expect(itemFingerprint(noteId, c.line, c.text)).toBe(c.fp);
    });
  }
  for (const c of corpus.items) {
    it(`items/${c.id}`, () => {
      const got = noteItems(noteId, c.text, c.labelSet);
      const stated = got.map((item) => {
        const rest: Record<string, unknown> = { ...item };
        delete rest.fp;
        delete rest.noteId;
        return rest;
      });
      expect(stated).toEqual(c.items);
      for (const item of got) {
        expect(item.noteId).toBe(noteId);
        expect(item.fp).toBe(itemFingerprint(noteId, item.line, bodyLine(c.text, item.line)));
      }
    });
  }
  for (const c of corpus.apply) {
    it(`apply/${c.id}`, () => {
      const ops = c.ops.map((o) => toOp(c.text, o));
      const r = applyItemOps(c.text, ops, { noteId, labelSet: c.labelSet, at: c.at ?? null });
      if (c.output !== undefined) {
        expect(r).toEqual({ status: "ok", text: c.output });
      } else {
        const want: Record<string, unknown> = { status: c.status, reason: c.reason };
        if (c.op !== undefined) want.op = c.op;
        expect(r).toEqual(want);
      }
    });
  }
  for (const c of corpus.keys) {
    it(`keys/${c.id}`, () => {
      expect(noteKeyValues(parseNote(c.text))).toEqual(c.keys);
    });
  }
});
