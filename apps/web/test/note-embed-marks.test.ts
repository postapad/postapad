import { readdirSync, readFileSync, statSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it, vi } from "vitest";
import type { Ulid } from "@postapad/core";

const A = "01JFD3Q8ZK7W2N5V9XGMRT4B6A";
const texts: Record<string, string> = {
  [A]: `---\nid: ${A}\n---\n- [ ] item\nsee [x] here\n`,
};

vi.mock("../src/notes", () => ({
  getEntry: (id: string) => (id in texts ? { rev: "1", trashedAt: null } : undefined),
  getText: (id: string) => Promise.resolve({ text: texts[id]!, rev: "1" }),
}));

const { flattenWithNotes } = await import("../src/note-embed/vault");
const { markOrigins } = await import("../src/note-embed/toggle");

const root = { key: "ROOT", id: null as Ulid | null, trashed: false, code: false as const };
const MARKS = /[]/;

describe("origin marks", () => {
  it("never appear in the flattening that export, print and the box use", async () => {
    const source = `![[${A}]]`;
    const flat = await flattenWithNotes({ ...root, body: source }, source);
    expect(flat.text).toContain("- [ ] item");
    expect(MARKS.test(flat.text)).toBe(false);
  });

  it("appear only when a caller asks for them, and are removable", async () => {
    const source = `![[${A}]]`;
    const marked = await flattenWithNotes({ ...root, body: source }, source, (id, body) =>
      markOrigins(id, body, ["x"]),
    );
    expect(MARKS.test(marked.text)).toBe(true);
  });

  it("are requested by the toggle path only", () => {
    const users: string[] = [];
    const walk = (dir: string): void => {
      for (const f of readdirSync(dir)) {
        const p = join(dir, f);
        if (statSync(p).isDirectory()) walk(p);
        else if (/\.tsx?$/.test(f) && readFileSync(p, "utf8").includes("markOrigins("))
          users.push(f);
      }
    };
    walk(join(__dirname, "../src"));
    expect(users.sort()).toEqual(["app-host.ts", "toggle.ts"]);
  });
});
