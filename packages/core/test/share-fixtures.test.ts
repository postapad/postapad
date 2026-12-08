// Share bundle corpus (fixtures/share/cases.json, contract in docs/SHARE.md and fixtures/share/README.md).
// Test names use the full case id.
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import {
  SHARE_README_TEXT,
  noteTextSha256,
  openShareBundle,
  planShareImport,
  sha256Hex,
  utf8Decode,
  writeShareBundle,
  writeZip,
  type ShareBundle,
  type ShareOpenResult,
} from "../src/index";

const base = fileURLToPath(new URL("../../../fixtures/share/", import.meta.url));
const bytes = (rel: string): Uint8Array => new Uint8Array(readFileSync(join(base, rel)));

interface Src {
  path: string;
  source: string;
  id?: string;
  noteId?: string;
}
interface PackCase {
  id: string;
  input: {
    created: string;
    generator: string;
    notes: Src[];
    attachments?: Src[];
    vaultFiles?: Src[];
  };
  output: string;
}
interface OpenCase {
  id: string;
  file: string;
  expect: Record<string, unknown>;
}
interface SyntheticCase {
  id: string;
  manifestBytes: number;
  expect: Record<string, unknown>;
}
interface ImportCase {
  id: string;
  bundle: string;
  existing: { id: string; source?: string; text?: string }[];
  choice: "keep-both" | "skip";
  expect: Record<string, unknown>;
}
const cases = JSON.parse(readFileSync(join(base, "cases.json"), "utf8")) as {
  readme: string;
  pack: PackCase[];
  open: OpenCase[];
  synthetic: SyntheticCase[];
  import: ImportCase[];
};

/** The language-neutral shape of an open result, as written in cases.json. */
function summary(r: ShareOpenResult): Record<string, unknown> {
  if (r.status === "invalid") return { status: r.status, error: r.error };
  if (r.kind === "plain")
    return { status: r.status, kind: r.kind, files: r.files.map((f) => f.name) };
  return {
    status: r.status,
    kind: r.kind,
    created: r.manifest.created,
    generator: r.manifest.generator,
    notes: r.notes.map((n) => ({ path: n.path, id: n.id, verdict: n.verdict })),
    attachments: r.attachments.map((a) => ({ path: a.path, noteId: a.noteId, verdict: a.verdict })),
    vaultFiles: r.vaultFiles.map((f) => ({ path: f.path, verdict: f.verdict })),
    unlisted: r.unlisted,
  };
}

describe("share corpus", () => {
  it("readme: README.txt is the fixed text", () => {
    expect(utf8Decode(bytes(cases.readme))).toBe(SHARE_README_TEXT);
  });

  for (const c of cases.pack) {
    it(`pack/${c.id}: writing the input gives the exact bytes`, () => {
      const src = (s: Src) => ({ path: s.path, data: bytes(s.source) });
      const out = writeShareBundle({
        created: c.input.created,
        generator: c.input.generator,
        notes: c.input.notes.map((n) => ({ id: n.id!, ...src(n) })),
        attachments: (c.input.attachments ?? []).map((a) => ({ noteId: a.noteId!, ...src(a) })),
        vaultFiles: (c.input.vaultFiles ?? []).map(src),
      });
      expect(sha256Hex(out)).toBe(sha256Hex(bytes(c.output)));
      expect(out).toEqual(bytes(c.output));
    });
  }

  for (const c of cases.open) {
    it(`open/${c.id}`, () => {
      expect(summary(openShareBundle(bytes(c.file)))).toEqual(c.expect);
    });
  }

  for (const c of cases.synthetic) {
    it(`synthetic/${c.id}`, () => {
      const zip = writeZip(
        [{ name: "postapad-share.json", data: new Uint8Array(c.manifestBytes).fill(0x20) }],
        { date: 0x21, time: 0 },
      );
      expect(summary(openShareBundle(zip))).toEqual(c.expect);
    });
  }

  for (const c of cases.import) {
    it(`import/${c.id}`, () => {
      const opened = openShareBundle(bytes(c.bundle));
      expect(opened.status === "ok" && opened.kind === "bundle").toBe(true);
      const existing = new Map(
        c.existing.map((e) => [
          e.id.toUpperCase(),
          e.source !== undefined ? sha256Hex(bytes(e.source)) : noteTextSha256(e.text ?? ""),
        ]),
      );
      const plan = planShareImport(opened as ShareBundle, existing, c.choice);
      expect({
        conflicts: plan.conflicts,
        notes: plan.notes.map((n) => ({ path: n.path, action: n.action })),
        attachments: plan.attachments.map((a) => ({ path: a.path, action: a.action })),
        vaultFiles: plan.vaultFiles.map((f) => f.path),
        refused: plan.refused,
      }).toEqual(c.expect);
    });
  }
});
