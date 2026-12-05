import { execFileSync } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { findPlanningId } from "./lib/planning-ids.mjs";

const SCRIPT = join(dirname(fileURLToPath(import.meta.url)), "check-commit-messages.mjs");

// Identifiers are assembled here so that this file does not contain its own matches.
const task = ["T", "2", "-", "49"].join("");
const decision = ["D", "-", "085"].join("");
const question = ["Q", "-", "12"].join("");
const invariant = ["I", "-", "10"].join("");
const criterion = ["AC", "-", "1"].join("");
const finding = ["F", "-", "1"].join("");

describe("planning identifiers in commit messages", () => {
  it.each([task, decision, question, invariant, criterion, finding])("rejects %s", (id) => {
    expect(findPlanningId(`Fix the parser (${id})`)?.id).toBe(id);
    expect(findPlanningId(`Subject\n\nBody mentions ${id}.`)?.id).toBe(id);
  });

  it("rejects the private planning repository", () => {
    expect(findPlanningId(["see internal", "docs/share"].join("-"))).not.toBeNull();
  });

  it("accepts plain descriptions and look-alikes", () => {
    for (const ok of [
      "Add the sidebar search",
      "Read UTF-8 files",
      "Support ISO-8601 dates",
      "Bump core to 0.23.2",
      "Fix the AC-less case",
      "x264-1 is not an id",
    ])
      expect(findPlanningId(ok), ok).toBeNull();
  });

  it("ignores git comment lines", () => {
    expect(findPlanningId(`Subject\n# ${task} in a comment\n`)).toBeNull();
  });
});

describe("commit-msg script", () => {
  const run = (message: string): number => {
    const dir = mkdtempSync(join(tmpdir(), "commit-msg-"));
    const file = join(dir, "MSG");
    try {
      writeFileSync(file, message);
      execFileSync("node", [SCRIPT, "--file", file], { stdio: "pipe" });
      return 0;
    } catch (error) {
      return (error as { status: number }).status;
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  };

  it("exits 0 for a clean message and 1 for a message with an identifier", () => {
    expect(run("Add the sidebar search\n")).toBe(0);
    expect(run(`Add the sidebar search (${task})\n`)).toBe(1);
  });
});
