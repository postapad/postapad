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
});
