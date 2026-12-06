import { readFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { POP, SOFT, springAt, springEasing, springPeak } from "../src/motion-content/spring";

const here = dirname(fileURLToPath(import.meta.url));
const css = readFileSync(resolve(here, "../src/styles/cubical-motion-content.css"), "utf8")
  .replace(/\r\n/g, "\n")
  .replace(/\/\*[\s\S]*?\*\//g, "");

/** The numbers of a CSS custom property holding a linear() easing, as written in the file. */
function linearOf(name: string): string {
  const m = new RegExp(String.raw`${name}:\s*linear\(([^)]*)\)`).exec(css);
  return (m?.[1] ?? "")
    .split(",")
    .map((s) => s.trim())
    .join(", ");
}

/** A selector list split at its top-level commas (not the ones inside :is() / :not()). */
function topLevel(selector: string): string[] {
  const out: string[] = [];
  let depth = 0;
  let start = 0;
  for (let i = 0; i < selector.length; i++) {
    const ch = selector[i];
    if (ch === "(") depth++;
    else if (ch === ")") depth--;
    else if (ch === "," && depth === 0) {
      out.push(selector.slice(start, i).trim());
      start = i + 1;
    }
  }
  out.push(selector.slice(start).trim());
  return out;
}

describe("content motion springs", () => {
  it("start at 0, end exactly at 1 and settle before the end", () => {
    for (const s of [SOFT, POP]) {
      expect(springAt(0, s)).toBe(0);
      expect(springAt(1, s)).toBe(1);
      expect(springAt(-1, s)).toBe(0);
      expect(springAt(2, s)).toBe(1);
      expect(Math.abs(springAt(0.999, s) - 1)).toBeLessThan(0.01);
    }
  });

  it("overshoot a little (soft) or clearly (pop), never wildly", () => {
    expect(springPeak(SOFT)).toBeGreaterThan(1.005);
    expect(springPeak(SOFT)).toBeLessThan(1.05);
    expect(springPeak(POP)).toBeGreaterThan(1.1);
    expect(springPeak(POP)).toBeLessThan(1.25);
  });

  it("are the curves written in cubical-motion-content.css", () => {
    expect(`linear(${linearOf("--mc-soft")})`).toBe(springEasing(SOFT));
    expect(`linear(${linearOf("--mc-pop")})`).toBe(springEasing(POP));
  });
});

describe("cubical-motion-content.css", () => {
  it("is one prefers-reduced-motion: no-preference block", () => {
    const body = css.trim();
    expect(body.startsWith("@media (prefers-reduced-motion: no-preference) {")).toBe(true);
    let depth = 0;
    for (let i = 0; i < body.length; i++) {
      if (body[i] === "{") depth++;
      else if (body[i] === "}") {
        depth--;
        if (depth === 0) expect(i).toBe(body.length - 1); // the first block closes at the very end
      }
    }
    expect(depth).toBe(0);
  });

  it("scopes every rule to the cubical style", () => {
    // Selector preludes: text before each "{" back to the previous "{", "}" or ";".
    const preludes = [...css.matchAll(/([^{};]+)\{/g)].map((m) =>
      m[1]!.trim().replace(/\s+/g, " "),
    );
    const rules = preludes.filter(
      (p) => !p.startsWith("@") && !/^(from|to|[\d.]+%)(\s*,\s*(from|to|[\d.]+%))*$/.test(p),
    );
    expect(rules.length).toBeGreaterThan(20);
    for (const sel of rules)
      for (const part of topLevel(sel)) expect(part, sel).toMatch(/^:root\[data-style="cubical"\]/);
  });

  it("never waits for or delays anything: no exit animation hooks", () => {
    expect(css).not.toMatch(/animationend|transitionend/);
  });
});
