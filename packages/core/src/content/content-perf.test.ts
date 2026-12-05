// Adversarial inputs for the content scan (labels, brackets, checkboxes, title): each must
// finish in a time that grows linearly with the text. Budgets are generous (CI machines are
// slow, and test files run in parallel) but a quadratic loop over ~1 MB would take minutes.

import { describe, expect, it } from "vitest";
import { findCheckboxes } from "./checkboxes";
import { renameLabel, resolveLabel, unresolveLabel } from "./edit";
import { findLabels } from "./labels";
import { scanBody } from "./scan";
import { deriveTitle } from "./title";

const SET = ["idea", "x"];
const BUDGET_MS = 3000;

/** Distinct-length backtick runs: "` `` ``` ...", about 1 MB. */
function growingBackticks(): string {
  const parts: string[] = [];
  let size = 0;
  for (let n = 1; size < 1_000_000; n++) {
    parts.push("`".repeat(n));
    size += n + 1;
  }
  return parts.join(" ");
}

const CASES: Record<string, string> = {
  "200k open brackets": "[".repeat(200_000),
  "200k close brackets": "]".repeat(200_000),
  "100k unclosed [a": "[a".repeat(100_000),
  "50k ~~[": "~~[".repeat(50_000),
  "nested brackets around a label": `${"[".repeat(100_000)}idea${"]".repeat(100_000)}`,
  "nested label brackets": "[idea".repeat(100_000) + "]".repeat(100_000),
  "reference chains [a][a]": "[a][".repeat(250_000),
  "reference chains with definition": `[a]: http://x\n\n${"[a][a][idea]".repeat(80_000)}`,
  "nested reference chains": `[a]: x\n\n${"[a][".repeat(150_000)}${"]".repeat(150_000)}`,
  "many labels": "[idea] ".repeat(150_000),
  "many struck labels": "~~[idea]~~ ".repeat(80_000),
  "struck labels inside one long strike": `~~ x ${"[idea] ".repeat(100_000)}~~`,
  "labels in links": "[[idea](u)] ".repeat(80_000),
  "unclosed backticks, growing runs": growingBackticks(),
  "backtick pairs": "`a` ".repeat(250_000),
  "unmatched single backticks then more": "` ``` ".repeat(150_000),
  "500k tildes": "~".repeat(500_000),
  "tilde pairs": "~~a ".repeat(250_000),
  escapes: "\\[".repeat(250_000),
  "block quote markers": `${"> ".repeat(300_000)}[idea]`,
  "list markers": `${"- ".repeat(300_000)}[ ] [idea]`,
  "many task items": "- [ ] [idea] a\n".repeat(60_000),
  "many quoted task items": "> - [x] a [x]\n".repeat(60_000),
  "nested fences": "```\n~~~\n````\n> ```\n".repeat(50_000),
  "unclosed fence with brackets": `\`\`\`\n${"[idea]\n".repeat(150_000)}`,
  "long thematic line": `${"- ".repeat(250_000)}x`,
  "long table-like line": `|${"-|".repeat(250_000)}x\n${"-|".repeat(100_000)}`,
  "many short lines": "[idea]\n".repeat(200_000),
  "lines of text joined into one run": "a [idea] ~~b\n".repeat(80_000),
  "many reference definitions": "[idea]: x\n".repeat(80_000),
  "100k angle brackets": "<a ".repeat(100_000) + "[idea]",
  "long emphasis": `${"*a ".repeat(150_000)}[idea]`,
  "heading with trailing spaces": `# a${" ".repeat(300_000)}b`,
};

function time(f: () => void): number {
  const t = performance.now();
  f();
  return performance.now() - t;
}

describe("content scan stays linear on adversarial input", () => {
  for (const [name, body] of Object.entries(CASES)) {
    it(name, () => {
      const ms = time(() => {
        scanBody(body);
        findLabels(body, SET);
        findCheckboxes(body);
        deriveTitle(body);
      });
      expect(ms).toBeLessThan(BUDGET_MS);
    });
  }

  it("label edits on a large body", () => {
    const body = `${"~~[idea]~~ [idea] [x] ".repeat(15_000)}\n`;
    const ms = time(() => {
      resolveLabel(body, SET, 1);
      unresolveLabel(body, SET, 0);
      renameLabel(body, "idea", "thought");
    });
    expect(ms).toBeLessThan(BUDGET_MS);
  });

  it("results scale with the input (spot check)", () => {
    const body = "~~[idea]~~ [x] `[idea]` ";
    const small = findLabels(body.repeat(10), SET);
    const big = findLabels(body.repeat(10_000), SET);
    expect(small.length).toBe(20);
    expect(big.length).toBe(20_000);
  });
});
