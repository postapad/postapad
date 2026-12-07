// Shape check of the git sync scenario corpus (fixtures/git-sync/, contract in fixtures/git-sync/README.md
// and docs/GIT-SYNC.md section 10). The engine runs these scenarios once it exists; this test only keeps
// the corpus well-formed and in step with the types (merge rows, report kinds).
import { readFileSync, readdirSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { FILENAME_STRATEGIES, isUlid } from "@postapad/core";
import {
  MAX_COMMIT_FILE_BYTES,
  MERGE_ROWS,
  NEVER_COMMITTED,
  SYNC_REPORT_KINDS,
  type MergeRow,
} from "../src/index";

const dir = fileURLToPath(new URL("../../../fixtures/git-sync/scenarios/", import.meta.url));
const files = readdirSync(dir)
  .filter((f) => f.endsWith(".json"))
  .sort();

type Json = null | boolean | number | string | Json[] | { [key: string]: Json };
type Obj = Record<string, Json>;

const ISO_WITH_OFFSET = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}[+-]\d{2}:\d{2}$/;
const LONE_SURROGATE = /[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/;
const KEBAB = /^[a-z0-9]+(-[a-z0-9]+)*$/;
const BASE64 = /^(?:[A-Za-z0-9+/]{4})*(?:[A-Za-z0-9+/]{2}==|[A-Za-z0-9+/]{3}=)?$/;
const REPORT_FIELDS: Record<string, "string" | "number"> = {
  noteId: "string",
  path: "string",
  otherPath: "string",
  newNoteId: "string",
  size: "number",
  text: "string",
};

function isObj(v: Json | undefined): v is Obj {
  return typeof v === "object" && v !== null && !Array.isArray(v);
}

function expectKeys(v: Obj, keys: readonly string[], where: string): void {
  expect(Object.keys(v).sort(), where).toEqual([...keys].sort());
}

/** Keys in UTF-16 code unit order, so the files are deterministic and diffs stay small. */
function expectSorted(keys: string[], where: string): void {
  const sorted = [...keys].sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));
  expect(keys, `${where}: keys must be sorted`).toEqual(sorted);
}

function isNeverCommitted(path: string): boolean {
  return NEVER_COMMITTED.some((p) => (p.endsWith("/") ? path.startsWith(p) : path === p));
}

/** Size in bytes of an entry. */
function entrySize(entry: Obj): number {
  if (typeof entry.text === "string") return new TextEncoder().encode(entry.text).length;
  if (typeof entry.base64 === "string") return Math.floor((entry.base64.length * 3) / 4);
  const synthetic = entry.synthetic as Obj;
  return synthetic.size as number;
}

function checkTree(tree: Json | undefined, where: string, nullable: boolean): void {
  if (tree === null && nullable) return;
  expect(isObj(tree), `${where} must be an object`).toBe(true);
  const t = tree as Obj;
  expectSorted(Object.keys(t), where);
  for (const [path, entry] of Object.entries(t)) {
    const at = `${where}["${path}"]`;
    expect(
      path.split("/").every((seg) => seg !== "" && seg !== "." && seg !== ".."),
      at,
    ).toBe(true);
    expect(path.includes("\\"), `${at}: use /`).toBe(false);
    expect(isObj(entry), at).toBe(true);
    const e = entry as Obj;
    const kinds = Object.keys(e);
    expect(kinds.length, `${at}: exactly one of text, base64, synthetic`).toBe(1);
    if ("text" in e) {
      expect(typeof e.text, at).toBe("string");
      expect(LONE_SURROGATE.test(e.text as string), `${at}: text must be valid Unicode`).toBe(
        false,
      );
    } else if ("base64" in e) {
      expect(typeof e.base64 === "string" && BASE64.test(e.base64), `${at}: base64`).toBe(true);
    } else {
      expect(isObj(e.synthetic), `${at}: synthetic`).toBe(true);
      const s = e.synthetic as Obj;
      expectKeys(s, ["size", "byte"], `${at}.synthetic`);
      expect(Number.isInteger(s.size) && (s.size as number) > 0, `${at}: size`).toBe(true);
      const byte = s.byte as number;
      expect(Number.isInteger(byte) && byte >= 0 && byte <= 255, `${at}: byte`).toBe(true);
    }
  }
}

function checkReport(report: Json | undefined, where: string): void {
  expect(Array.isArray(report), where).toBe(true);
  for (const [i, item] of (report as Json[]).entries()) {
    const at = `${where}[${i}]`;
    expect(isObj(item), at).toBe(true);
    const it = item as Obj;
    expect((SYNC_REPORT_KINDS as readonly string[]).includes(it.kind as string), `${at}.kind`).toBe(
      true,
    );
    for (const [key, value] of Object.entries(it)) {
      if (key === "kind") continue;
      expect(REPORT_FIELDS[key], `${at}: unknown field ${key}`).toBeDefined();
      expect(typeof value, `${at}.${key}`).toBe(REPORT_FIELDS[key]);
    }
    for (const key of ["noteId", "newNoteId"] as const) {
      if (key in it) expect(isUlid(it[key]), `${at}.${key}`).toBe(true);
    }
  }
}

const scenarios = files.map((file) => ({
  file,
  data: JSON.parse(readFileSync(join(dir, file), "utf8")) as Json,
}));

describe("git sync scenario corpus", () => {
  it("has scenarios", () => {
    expect(files.length).toBeGreaterThan(0);
  });

  it("covers every row of the merge table", () => {
    const rows = new Set(scenarios.map((s) => (s.data as Obj).row));
    const missing = MERGE_ROWS.filter((row: MergeRow) => !rows.has(row));
    expect(missing).toEqual([]);
  });

  for (const { file, data } of scenarios) {
    it(`git-sync/${file.replace(/\.json$/, "")}`, () => {
      expect(isObj(data)).toBe(true);
      const s = data as Obj;
      expectKeys(
        s,
        ["format", "id", "row", "description", "env", "base", "local", "remote", "expected"],
        file,
      );
      expect(s.format).toBe(1);
      expect(typeof s.id === "string" && KEBAB.test(s.id)).toBe(true);
      expect(`${s.id as string}.json`).toBe(file);
      expect((MERGE_ROWS as readonly string[]).includes(s.row as string)).toBe(true);
      expect(typeof s.description === "string" && s.description.trim() !== "").toBe(true);

      const env = s.env as Obj;
      expectKeys(env, ["now", "newIds", "deviceLabel", "fileNaming"], "env");
      expect(typeof env.now === "string" && ISO_WITH_OFFSET.test(env.now)).toBe(true);
      expect(Array.isArray(env.newIds) && env.newIds.every((id) => isUlid(id))).toBe(true);
      expect(typeof env.deviceLabel === "string" && env.deviceLabel !== "").toBe(true);
      expect((FILENAME_STRATEGIES as readonly Json[]).includes(env.fileNaming ?? null)).toBe(true);

      checkTree(s.base, "base", true);
      checkTree(s.local, "local", false);
      checkTree(s.remote, "remote", true);

      const exp = s.expected as Obj;
      expectKeys(exp, ["local", "remote", "commit", "report"], "expected");
      checkTree(exp.local, "expected.local", false);
      checkTree(exp.remote, "expected.remote", true);
      checkReport(exp.report, "expected.report");

      if (exp.commit === null) {
        // Nothing pushed: the remote is exactly as it was.
        expect(exp.remote, "expected.remote without a commit").toEqual(s.remote);
      } else {
        expect(isObj(exp.commit)).toBe(true);
        expectKeys(exp.commit as Obj, ["message"], "expected.commit");
        // The commit message is the save time and nothing else.
        expect((exp.commit as Obj).message).toBe(env.now);
        expect(exp.remote, "a commit leaves a remote tree").not.toBeNull();
      }

      // Local trees hold only what storage manages: never a path of the never-committed list.
      for (const tree of [s.local, exp.local] as Obj[]) {
        for (const path of Object.keys(tree)) expect(isNeverCommitted(path), path).toBe(false);
      }
      // Nothing over the size limit is ever committed.
      if (isObj(exp.remote)) {
        for (const [path, entry] of Object.entries(exp.remote)) {
          expect(entrySize(entry as Obj) <= MAX_COMMIT_FILE_BYTES, path).toBe(true);
        }
      }
    });
  }
});
