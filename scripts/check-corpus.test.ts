import { cpSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
// @ts-expect-error plain ESM script without type declarations
import { checkCorpus, validateSchema } from "./check-corpus.mjs";

const repoRoot = resolve(__dirname, "..");
const tempDirs: string[] = [];

/** Copies fixtures/format into a temp repo so a test can break it. */
function copyCorpus(): { root: string; base: string } {
  const root = mkdtempSync(join(tmpdir(), "corpus-"));
  tempDirs.push(root);
  const base = join(root, "fixtures", "format");
  cpSync(join(repoRoot, "fixtures", "format"), base, { recursive: true });
  for (const dir of ["labels", "links", "share"])
    cpSync(join(repoRoot, "fixtures", dir), join(root, "fixtures", dir), { recursive: true });
  return { root, base };
}

function editJson(file: string, change: (j: Record<string, unknown>) => void): void {
  const json = JSON.parse(readFileSync(file, "utf8"));
  change(json);
  writeFileSync(file, JSON.stringify(json));
}

afterEach(() => {
  for (const d of tempDirs.splice(0)) rmSync(d, { recursive: true, force: true });
});

describe("corpus check", () => {
  it("passes for the real corpus", () => {
    expect(checkCorpus(repoRoot)).toEqual([]);
  });

  it("reports a listed file that is missing", () => {
    const { root, base } = copyCorpus();
    rmSync(join(base, "edit", "basic-set-title.out.md"));
    expect(checkCorpus(root).join("\n")).toMatch(/basic-set-title\.out\.md: file is missing/);
  });

  it("reports a fixture file that no case references", () => {
    const { root, base } = copyCorpus();
    writeFileSync(join(base, "edit", "stray.md"), "x\n");
    expect(checkCorpus(root).join("\n")).toMatch(/edit\/stray\.md: not referenced/);
  });

  it("reports a manifest that breaks the schema", () => {
    const { root, base } = copyCorpus();
    editJson(join(base, "manifest.json"), (m) => {
      (m.edits as Record<string, unknown>[])[0].ops = [{ op: "rename", key: "title" }];
    });
    expect(checkCorpus(root).join("\n")).toMatch(/manifest\.json \$\.edits\[0\]\.ops\[0\]/);
  });

  it("reports duplicate case ids", () => {
    const { root, base } = copyCorpus();
    editJson(join(base, "manifest.json"), (m) => {
      const s = m.sanitize as Record<string, unknown>[];
      s.push({ ...s[0] });
    });
    expect(checkCorpus(root).join("\n")).toMatch(/duplicate case id sanitize\/plain/);
  });

  it("reports segment lengths that do not match the file", () => {
    const { root, base } = copyCorpus();
    editJson(join(base, "expected.json"), (j) => {
      const fx = (j.fixtures as { segments: { body: number } }[])[0];
      fx.segments.body += 1;
    });
    expect(checkCorpus(root).join("\n")).toMatch(/basic\.md: segments sum to/);
  });

  it("reports a label index beyond the input's labels", () => {
    const { root, base } = copyCorpus();
    editJson(join(base, "manifest.json"), (m) => {
      const ed = (m.edits as { id: string; ops: { index?: number }[] }[]).find(
        (e) => e.id === "korean-resolve-label",
      );
      ed!.ops[0].index = 9;
    });
    expect(checkCorpus(root).join("\n")).toMatch(/korean-resolve-label: resolveLabel index 9/);
  });

  it("rejects schema keywords the validator does not implement", () => {
    expect(() => validateSchema("x", { format: "email" })).toThrow(/not supported/);
  });

  it("validates oneOf, types and patterns", () => {
    const schema = {
      oneOf: [{ type: "string", pattern: "^a" }, { type: "null" }],
    };
    expect(validateSchema("abc", schema)).toEqual([]);
    expect(validateSchema(null, schema)).toEqual([]);
    expect(validateSchema("b", schema)).toHaveLength(1);
    expect(validateSchema(3, schema)).toHaveLength(1);
  });

  it("labels: reports a missing write output and an orphan file", () => {
    const { root } = copyCorpus();
    const labels = join(root, "fixtures", "labels");
    rmSync(join(labels, "write", "basic-add.out.json"));
    writeFileSync(join(labels, "stray.json"), "{}");
    const text = checkCorpus(root).join("\n");
    expect(text).toMatch(/writes\/basic-add output write\/basic-add\.out\.json: file is missing/);
    expect(text).toMatch(/labels\/stray\.json: not referenced/);
  });

  it("labels: reports a status that disagrees with the file's JSON syntax", () => {
    const { root } = copyCorpus();
    const labels = join(root, "fixtures", "labels");
    editJson(join(labels, "manifest.json"), (j) => {
      const parse = j.parse as { id: string; error?: string }[];
      parse.find((c) => c.id === "duplicate-key")!.error = "invalid-json";
    });
    expect(checkCorpus(root).join("\n")).toMatch(
      /duplicate-key: error invalid-json but the file is JSON/,
    );
  });

  it("labels: reports a write output that does not match the file schema", () => {
    const { root } = copyCorpus();
    const labels = join(root, "fixtures", "labels");
    writeFileSync(
      join(labels, "write", "create-new.out.json"),
      '{"version": 1, "labels": [{"name": "a", "slot": 10}]}\n',
    );
    expect(checkCorpus(root).join("\n")).toMatch(
      /create-new: output does not match labels\.schema\.json/,
    );
  });

  it("share: reports an unreferenced archive and an unknown verdict", () => {
    const { root } = copyCorpus();
    const share = join(root, "fixtures", "share");
    writeFileSync(join(share, "bad", "stray.zip"), "x");
    editJson(join(share, "cases.json"), (j) => {
      const open = j.open as { expect: { notes?: { verdict: string }[] } }[];
      open[0]!.expect.notes![0]!.verdict = "fine";
    });
    const text = checkCorpus(root).join("\n");
    expect(text).toMatch(/share\/bad\/stray\.zip: not referenced/);
    expect(text).toMatch(/share\/open\/basic: unknown verdict fine/);
  });

  it("share: reports age cases with an unknown code, key or missing plain", () => {
    const { root } = copyCorpus();
    const share = join(root, "fixtures", "share");
    editJson(join(share, "cases.json"), (j) => {
      type Try = { expect: string; identities?: string[] };
      const age = j.age as { id: string; plain?: string; tries: Try[] }[];
      age[0]!.tries[0]!.expect = "fine";
      age[0]!.tries.push({ expect: "ok", identities: ["mallory"] });
      delete age[1]!.plain;
    });
    const text = checkCorpus(root).join("\n");
    expect(text).toMatch(/share\/age\/ts-passphrase: unknown expect fine/);
    expect(text).toMatch(/share\/age\/ts-passphrase: unknown key mallory/);
    expect(text).toMatch(/share\/age\/rust-passphrase: a try expects ok without plain/);
  });
});
