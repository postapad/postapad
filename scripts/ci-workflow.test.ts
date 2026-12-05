import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";

// contrast:check launches Chromium, so CI must install the browsers before it runs
// (a fresh runner has none; this once turned the whole pipeline red).
describe("CI workflow step order", () => {
  it("installs Playwright browsers before any step that launches one", () => {
    const yml = readFileSync(new URL("../.github/workflows/ci.yml", import.meta.url), "utf8");
    const steps = yml.split(/\r?\n/).filter((l) => /^\s+- run: /.test(l));
    const idx = (needle: string) => steps.findIndex((l) => l.includes(needle));
    const install = idx("playwright install");
    expect(install).toBeGreaterThanOrEqual(0);
    for (const n of ["contrast:check", "test:e2e"]) {
      expect(idx(n)).toBeGreaterThan(install);
    }
  });
});
