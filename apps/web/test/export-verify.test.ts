// The archive the app exports (the same planner and ZIP writer the desktop save dialog uses) must pass the command
// line `postapad verify`, and a hand-broken copy must not. Needs the built binary: POSTAPAD_BIN, else
// target/debug/postapad[.exe]; the test is skipped when neither exists (CI runs it in the Rust job).
import { spawnSync } from "node:child_process";
import { existsSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { afterAll, describe, expect, it } from "vitest";
import { planExport, type ExportNote } from "../src/io/exportPlan";
import { writeZip, type ZipEntry } from "@postapad/core";

const root = resolve(dirname(fileURLToPath(import.meta.url)), "../../..");
const bin =
  process.env.POSTAPAD_BIN && process.env.POSTAPAD_BIN !== ""
    ? process.env.POSTAPAD_BIN
    : join(root, "target", "debug", process.platform === "win32" ? "postapad.exe" : "postapad");
const have = existsSync(bin);

const dir = mkdtempSync(join(tmpdir(), "postapad-export-verify-"));
afterAll(() => rmSync(dir, { recursive: true, force: true, maxRetries: 5 }));

function note(id: string, title: string, group: string, body = "text"): ExportNote {
  const stamp = "2026-12-05T13:30:00+09:00";
  return {
    id,
    group,
    text: `---\nid: ${id}\ncreated: ${stamp}\nupdated: ${stamp}\npostapad: 1\n---\n# ${title}\n\n${body}\n`,
  };
}

const notes = [
  note("01JFD3R0000000000000000001", "Shopping ideas", ""),
  note("01JFD3R0000000000000000002", "주간 회의", "work", "- [ ] 안건\n"),
  note("01JFD3R0000000000000000003", "Same title", "work"),
  note("01JFD3R0000000000000000004", "Same title", "work"),
];
const entries = planExport(
  notes,
  "title",
  [
    {
      noteId: "01JFD3R0000000000000000001",
      name: "list.txt",
      data: new TextEncoder().encode("milk\n"),
    },
  ],
  [{ name: "labels.json", text: '{\n  "version": 1,\n  "labels": []\n}\n' }],
);

function verify(
  zip: Uint8Array,
  name: string,
): { code: number; out: { ok: boolean; notes: number } } {
  const file = join(dir, name);
  writeFileSync(file, zip);
  const r = spawnSync(bin, ["verify", "--json", file], { encoding: "utf8" });
  return { code: r.status ?? -1, out: JSON.parse(r.stdout) as { ok: boolean; notes: number } };
}

describe.skipIf(!have)("exported archive against `postapad verify`", () => {
  it("passes for what the exporter writes", () => {
    const { code, out } = verify(writeZip(entries, new Date(2026, 11, 6)), "good.zip");
    expect(code).toBe(0);
    expect(out).toMatchObject({ ok: true, notes: 4 });
  });

  it("flags an archive that was edited by hand", () => {
    const broken: ZipEntry[] = entries.map((e) =>
      e.name.endsWith("Shopping ideas.md")
        ? { name: e.name, data: new TextEncoder().encode("no frontmatter here\n") }
        : e,
    );
    const { code, out } = verify(writeZip(broken, new Date(2026, 11, 6)), "broken.zip");
    expect(code).not.toBe(0);
    expect(out.ok).toBe(false);
  });
});

it("builds the archive even when the binary is missing", () => {
  expect(entries.map((e) => e.name)).toContain(".postapad/labels.json");
});
