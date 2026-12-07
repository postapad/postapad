import { readFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { checkVaultFileName, isReservedFileStem, newSkillId } from "@postapad/core";
import { DEFAULT_LIMITS, validateParams } from "../src/protocol";

// The same fixture the Rust vault tests read: TS and Rust must agree on valid names.
const fixture = JSON.parse(
  readFileSync(
    join(fileURLToPath(new URL(".", import.meta.url)), "../../../fixtures/vault-file-names.json"),
    "utf8",
  ),
) as { valid: string[]; invalid: string[]; reservedStems: string[] };

describe("vault file names (shared fixture)", () => {
  it("core accepts exactly the valid names", () => {
    for (const n of fixture.valid) expect(() => checkVaultFileName(n), n).not.toThrow();
    for (const n of fixture.invalid) expect(() => checkVaultFileName(n), n).toThrow();
  });
  it("the sidecar protocol check agrees", () => {
    const ok = (name: string) => validateParams("readVaultFile", { name }, DEFAULT_LIMITS) === null;
    for (const n of fixture.valid) expect(ok(n), n).toBe(true);
    for (const n of fixture.invalid) expect(ok(n), n).toBe(false);
  });
  it("reserved stems are known and never chosen as a new skill id", () => {
    for (const s of fixture.reservedStems) {
      expect(isReservedFileStem(s), s).toBe(true);
      expect(newSkillId(s, new Set())).not.toBe(s);
    }
    expect(isReservedFileStem("console")).toBe(false);
  });
});
