// Golden corpus for `.postapad/labels.json` (fixtures/labels/manifest.json, contract in
// fixtures/README.md and docs/FORMAT.md 5.4). Test names use the full case id.
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import {
  LabelsFileWriteError,
  parseLabelsFile,
  resolveLabels,
  writeLabelsFile,
  type LabelsFileLabel,
} from "../src/index";

const base = fileURLToPath(new URL("../../../fixtures/labels/", import.meta.url));
const decoder = new TextDecoder("utf-8", { ignoreBOM: true, fatal: true });
const load = (rel: string): string => decoder.decode(new Uint8Array(readFileSync(join(base, rel))));

interface ParseCase {
  id: string;
  file: string;
  status: "valid" | "unsupported-version" | "invalid";
  error?: string;
  entries?: { name: string; color: string | null; slot: number | null; usable: boolean }[];
  resolved?: { name: string; color: string; slot: number | null }[];
}
interface WriteCase {
  id: string;
  input: string | null;
  labels: LabelsFileLabel[];
  output?: string;
  error?: "read-only";
}
const manifest = JSON.parse(readFileSync(join(base, "manifest.json"), "utf8")) as {
  parse: ParseCase[];
  writes: WriteCase[];
};

describe("labels corpus: parse", () => {
  for (const c of manifest.parse) {
    it(`parse/${c.id}`, () => {
      const r = parseLabelsFile(load(c.file));
      expect(r.status).toBe(c.status);
      if (r.status === "invalid") {
        expect(r.error).toBe(c.error);
        return;
      }
      expect(r.entries).toEqual(c.entries);
      expect(
        resolveLabels(r.entries).map(({ name, color, slot }) => ({ name, color, slot })),
      ).toEqual(c.resolved);
    });
  }
});

describe("labels corpus: writes", () => {
  for (const c of manifest.writes) {
    it(`writes/${c.id}`, () => {
      const input = c.input === null ? null : load(c.input);
      if (c.error) {
        let caught: unknown;
        try {
          writeLabelsFile(input, c.labels);
        } catch (e) {
          caught = e;
        }
        expect(caught).toBeInstanceOf(LabelsFileWriteError);
        expect((caught as LabelsFileWriteError).code).toBe(c.error);
        return;
      }
      const out = writeLabelsFile(input, c.labels);
      expect(out).toBe(load(c.output!));
      // The result reads back as the labels that were written.
      const back = parseLabelsFile(out);
      expect(back.status).toBe("valid");
      if (back.status !== "invalid") {
        expect(back.entries.map((e) => e.name)).toEqual(c.labels.map((l) => l.name));
      }
      // Writing the result again with every entry continued is the identity.
      const same = c.labels.map((l, i) => ({ ...l, from: i }));
      expect(writeLabelsFile(out, same)).toBe(out);
    });
  }
});
