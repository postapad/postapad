import { readFileSync } from "node:fs";
import { beforeAll, describe, expect, it } from "vitest";
// @ts-expect-error plain .mjs helpers without types
import { canonical, editReport, loadCore, nameReport, parseReport } from "./lib/debug-json.mjs";
// @ts-expect-error plain .mjs helpers without types
import { LABEL_SET, generateCase, makeRng, mutateText } from "./lib/diff-gen.mjs";
// @ts-expect-error plain .mjs helpers without types
import { generateNameCase } from "./lib/name-gen.mjs";

describe("differential fuzz helpers", () => {
  // The first use bundles the core with esbuild; do it once here so no single test carries that cost.
  beforeAll(() => loadCore(), 120_000);

  it("generates the same case for the same seed and index", () => {
    expect(generateCase(42, 7)).toEqual(generateCase(42, 7));
    expect(generateCase(42, 7)).not.toEqual(generateCase(43, 7));
  });

  it("most generated notes have a frontmatter block", () => {
    let blocks = 0;
    for (let i = 0; i < 300; i++)
      if (generateCase(1, i).text.replace("﻿", "").startsWith("---")) blocks++;
    expect(blocks).toBeGreaterThan(150);
  });

  it("reports UTF-16 offsets, sorted keys and a round trip", async () => {
    const text = readFileSync(new URL("../fixtures/format/korean.md", import.meta.url)).toString(
      "utf8",
    );
    const report = await parseReport(text, LABEL_SET);
    expect(report.roundTrip).toBe(true);
    expect(report.known.title).toBe("장보기 목록");
    const line = canonical(report);
    expect(line.indexOf('"bom"')).toBeLessThan(line.indexOf('"checkboxes"'));
  });

  it("mutates text deterministically", () => {
    const text = "---\ntitle: x\n---\n- [ ] a\n";
    const a = mutateText(makeRng(3), text);
    expect(a).toBe(mutateText(makeRng(3), text));
    const changed = Array.from({ length: 50 }, (_, s) => mutateText(makeRng(s), text) !== text);
    expect(changed.filter(Boolean).length).toBeGreaterThan(40);
  });

  it("generates file name cases that reach the 100-byte cut", async () => {
    expect(generateNameCase(9, 4)).toEqual(generateNameCase(9, 4));
    let long = 0;
    for (let i = 0; i < 200; i++) {
      const report = await nameReport(generateNameCase(9, i).name);
      if (new TextEncoder().encode(report.stem).length > 90) long++;
    }
    expect(long).toBeGreaterThan(10);
  });

  it("reports edit results and refusals", async () => {
    const ok = await editReport({ text: "- [ ] a\n", op: { op: "toggleCheckbox", index: 0 } });
    expect(ok).toEqual({ ok: true, text: "- [x] a\n" });
    const refused = await editReport({
      text: "---\nid: [\n---\n",
      op: { op: "set", key: "pinned", value: true },
    });
    expect(refused.ok).toBe(false);
  });
});
