import { readFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { ACCENT_IDS, UI_STYLES } from "@postapad/core";
import { THEMES, normalizeAppearance, nextTheme } from "../src/appearance/appearance";

const here = dirname(fileURLToPath(import.meta.url));
const css = readFileSync(resolve(here, "../src/styles/tokens.css"), "utf8");
const cubical = readFileSync(resolve(here, "../src/styles/tokens-cubical.css"), "utf8");
const boot = readFileSync(resolve(here, "../public/theme-boot.js"), "utf8");

/** Declarations of the first rule whose selector list is exactly `selector`, normalised to "name: value" lines. */
function block(selector: string, src = css, occurrence = 0): string[] {
  const esc = selector.replace(/[.*+?^${}()|[\]\\]/g, (ch) => `\\${ch}`);
  const re = new RegExp(`(?:^|\\n)\\s*${esc}\\s*\\{([^}]*)\\}`, "g");
  const matches = [...src.matchAll(re)];
  const m = matches[occurrence];
  if (!m) throw new Error(`selector not found: ${selector}`);
  return m[1]!
    .split(";")
    .map((d) => d.replace(/\s+/g, " ").trim())
    .filter(Boolean)
    .sort();
}
const names = (decls: string[]) => decls.map((d) => d.split(":")[0]!.trim());
const sizeToken = (n: string) => /^--(control|icon|border-w|focus-w|font-scale)/.test(n);

describe("dark theme blocks", () => {
  it("explicit dark and system dark declare the same tokens", () => {
    expect(block(':root[data-theme="dark"]')).toEqual(
      block(':root:not([data-theme="light"])', css, 0),
    );
  });

  it("high-contrast dark: explicit and system forms are identical", () => {
    expect(block(':root[data-theme="dark"][data-contrast="high"]')).toEqual(
      block(':root:not([data-theme="light"])[data-contrast="high"]'),
    );
  });

  it("high-contrast dark overrides every colour that high-contrast light sets", () => {
    const hcLight = names(block(':root[data-contrast="high"]')).filter((n) => !sizeToken(n));
    const hcDark = new Set(names(block(':root[data-theme="dark"][data-contrast="high"]')));
    const missing = hcLight.filter((n) => !hcDark.has(n));
    expect(missing).toEqual([]);
  });
});

describe("accent presets", () => {
  it("every non-default preset defines exactly the four accent shade names", () => {
    const expected = [
      "--accent-on-dark",
      "--accent-on-light",
      "--accent-solid",
      "--accent-solid-hover",
    ];
    for (const a of ACCENT_IDS.filter((x) => x !== "blue")) {
      expect(names(block(`:root[data-accent="${a}"]`)).sort(), a).toEqual(expected);
    }
  });
});

describe("cubical style tokens", () => {
  const light = ':root[data-style="cubical"]:not([data-contrast="high"])';
  const dark = ':root[data-style="cubical"][data-theme="dark"]:not([data-contrast="high"])';
  const sys = ':root[data-style="cubical"]:not([data-theme="light"]):not([data-contrast="high"])';
  it("explicit dark and system dark are identical", () => {
    expect(block(dark, cubical)).toEqual(block(sys, cubical));
  });
  it("every light colour token is also set in dark", () => {
    const d = new Set(names(block(dark, cubical)));
    expect(names(block(light, cubical)).filter((n) => !d.has(n))).toEqual([]);
  });
  it("mono has the four accent names and a dark primary swap", () => {
    expect(names(block(':root[data-accent="mono"]')).sort()).toEqual([
      "--accent-on-dark",
      "--accent-on-light",
      "--accent-solid",
      "--accent-solid-hover",
    ]);
    expect(
      block(':root[data-theme="dark"][data-accent="mono"]:not([data-contrast="high"])'),
    ).toEqual(
      block(':root:not([data-theme="light"])[data-accent="mono"]:not([data-contrast="high"])'),
    );
  });
});

describe("appearance module", () => {
  it("theme list is system, light, dark", () => {
    expect([...THEMES]).toEqual(["system", "light", "dark"]);
  });

  it("the no-flash boot script lists the same theme and accent values", () => {
    const list = (name: string): string[] => {
      const m = new RegExp(`var ${name} = \\[([^\\]]*)\\]`).exec(boot);
      return [...(m?.[1] ?? "").matchAll(/"([^"]+)"/g)].map((x) => x[1]!);
    };
    expect(list("THEMES")).toEqual([...THEMES]);
    expect(list("ACCENTS")).toEqual([...ACCENT_IDS]);
    expect(list("STYLES")).toEqual([...UI_STYLES]);
  });

  it("cycles system -> light -> dark -> system", () => {
    expect(nextTheme("system")).toBe("light");
    expect(nextTheme("light")).toBe("dark");
    expect(nextTheme("dark")).toBe("system");
  });

  it("normalises untrusted stored values", () => {
    expect(
      normalizeAppearance({ theme: "neon", accent: "pink", highContrast: "yes", fontScale: 9 }),
    ).toEqual({
      theme: "system",
      accent: "blue",
      uiStyle: "classic",
      highContrast: false,
      fontScale: 1,
    });
    expect(
      normalizeAppearance({ theme: "dark", accent: "green", highContrast: true, fontScale: 1.5 }),
    ).toEqual({
      theme: "dark",
      accent: "green",
      uiStyle: "classic",
      highContrast: true,
      fontScale: 1.5,
    });
  });
});
