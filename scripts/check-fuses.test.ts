import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
// @ts-expect-error plain ESM script without type declarations
import { compareFuses, parseFuses } from "./check-fuses.mjs";

const yaml = readFileSync(
  new URL("../apps/electron/electron-builder.yml", import.meta.url),
  "utf8",
);

describe("check-fuses", () => {
  it("reads every fuse of the builder config", () => {
    const f = parseFuses(yaml);
    expect(Object.keys(f)).toHaveLength(8);
    expect(f.runAsNode).toBe(false);
    expect(f.onlyLoadAppFromAsar).toBe(true);
  });

  it("matches a wire and reports a flipped or missing fuse", () => {
    const wanted = { runAsNode: false, onlyLoadAppFromAsar: true };
    expect(compareFuses(wanted, { 0: 48, 5: 49 })).toEqual([]);
    expect(compareFuses(wanted, { 0: 49, 5: 49 })).toEqual([
      "runAsNode: expected false, found true",
    ]);
    expect(compareFuses(wanted, { 0: 48 })).toHaveLength(1);
    expect(compareFuses({}, {})).toHaveLength(1);
  });
});
