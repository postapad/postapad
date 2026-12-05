// Resolve stamps (FORMAT.md 6.4): writing a stamp and removing it again gives back the original bytes, and a
// written stamp never changes the derived title. Random task lines built from the tricky pieces.
import { describe, expect, it } from "vitest";
import { findCheckboxes } from "./checkboxes";
import {
  resolveLabel,
  resolveLabelChanges,
  toggleCheckbox,
  toggleCheckboxChanges,
  unresolveLabel,
} from "./edit";
import { findLabelMatches } from "./labels";
import { deriveTitle } from "./title";

const AT = "2026-12-05T14:02:11+09:00";
const LABELS = ["idea", "긴급"];
const PIECES = [
  "buy",
  "우유",
  " ",
  "  ",
  "\t",
  "\\",
  "~~",
  "~",
  "`",
  "[idea]",
  "~~[긴급]~~",
  " ✅ 2026-12-01",
  "✅",
  "x",
  "[",
  "]",
];

function rng(seed: number): () => number {
  let s = seed >>> 0;
  return () => {
    s = (s + 0x6d2b79f5) >>> 0;
    let t = s;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 2 ** 32;
  };
}

function randomBody(r: () => number): string {
  const lines: string[] = [];
  const n = 1 + Math.floor(r() * 3);
  for (let i = 0; i < n; i++) {
    let line = r() < 0.8 ? (r() < 0.5 ? "- [ ] " : "- [x] ") : "";
    const k = Math.floor(r() * 6);
    for (let j = 0; j < k; j++) line += PIECES[Math.floor(r() * PIECES.length)]!;
    lines.push(line);
  }
  return lines.join("\n") + (r() < 0.5 ? "\n" : "");
}

describe("stamps round trip", () => {
  it("check with a stamp, then uncheck: the original bytes; the title does not change", () => {
    const r = rng(47);
    for (let n = 0; n < 4000; n++) {
      const body = randomBody(r);
      findCheckboxes(body).forEach((item, i) => {
        if (item.checked || item.leftover) return;
        const changes = toggleCheckboxChanges(body, i, AT, LABELS);
        const checked = toggleCheckbox(body, i, AT, LABELS);
        expect(deriveTitle(checked), JSON.stringify(body)).toBe(deriveTitle(body));
        if (changes.length < 2) return; // state only
        expect(findCheckboxes(checked)[i]?.resolvedAt).toBe(AT);
        expect(toggleCheckbox(checked, i, null, LABELS), JSON.stringify(body)).toBe(body);
      });
    }
  });

  it("resolve with a stamp, then unresolve: the original bytes", () => {
    const r = rng(86);
    for (let n = 0; n < 4000; n++) {
      const body = randomBody(r);
      findLabelMatches(body, LABELS).forEach((m, i) => {
        if (m.resolved || m.after) return;
        const changes = resolveLabelChanges(body, LABELS, i, AT);
        if (!changes.some((c) => c.insert.includes("✅"))) return; // state only or nothing
        const resolved = resolveLabel(body, LABELS, i, AT);
        expect(findLabelMatches(resolved, LABELS)[i]?.resolvedAt).toBe(AT);
        expect(unresolveLabel(resolved, LABELS, i), JSON.stringify(body)).toBe(body);
      });
    }
  });
});
