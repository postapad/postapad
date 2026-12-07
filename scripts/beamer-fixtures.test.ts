// Snapshot cases for the Beamer converter: fixtures/beamer/<name>.md must convert to <name>.tex.
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { markdownToBeamer } from "../packages/core/src/export/beamer";

const cases: [string, object][] = [
  ["basic", { labelSet: ["todo"], title: "Quarterly review" }],
  ["long", { maxFrameLines: 3 }],
];

describe("beamer fixtures", () => {
  for (const [name, opts] of cases) {
    it(`${name}.md converts to ${name}.tex`, () => {
      const dir = new URL("../fixtures/beamer/", import.meta.url);
      const out = markdownToBeamer(readFileSync(new URL(`${name}.md`, dir), "utf8"), opts);
      const exp = new URL(`${name}.tex`, dir);
      if (!existsSync(exp) && process.env.UPDATE_FIXTURES) writeFileSync(exp, out);
      expect(out).toBe(readFileSync(exp, "utf8"));
    });
  }
});
