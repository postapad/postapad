import { readFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { APP_BAR_COLORS, APP_BAR_COLORS_CUBICAL, toHexColor } from "../src/appearance/appearance";
import { buildManifest } from "../vite-plugin-pwa";

const here = dirname(fileURLToPath(import.meta.url));
const boot = readFileSync(resolve(here, "../public/theme-boot.js"), "utf8");
const tokens = readFileSync(resolve(here, "../src/styles/tokens.css"), "utf8");

describe("toHexColor", () => {
  it("converts computed opaque rgb() forms to lower-case hex", () => {
    expect(toHexColor("rgb(247, 248, 250)")).toBe("#f7f8fa");
    expect(toHexColor("rgb(37 42 48)")).toBe("#252a30");
    expect(toHexColor("rgba(0, 0, 0, 1)")).toBe("#000000");
    expect(toHexColor("  rgb(255, 255, 255)  ")).toBe("#ffffff");
  });

  it("returns null for transparent, unresolved or non-rgb values", () => {
    expect(toHexColor("")).toBeNull();
    expect(toHexColor("rgba(0, 0, 0, 0)")).toBeNull();
    expect(toHexColor("rgba(0, 0, 0, 0.5)")).toBeNull();
    expect(toHexColor("transparent")).toBeNull();
    expect(toHexColor("color(srgb 0.1 0.2 0.3)")).toBeNull();
  });
});

describe("app bar colours", () => {
  it("the boot script carries exactly the runtime values (first paint = later value)", () => {
    for (const hex of Object.values(APP_BAR_COLORS)) {
      expect(boot, hex).toContain(`"${hex}"`);
    }
  });

  it("the boot script carries the cubical bar colours too, equal to its tokens", () => {
    const cub = readFileSync(resolve(here, "../src/styles/tokens-cubical.css"), "utf8");
    for (const hex of Object.values(APP_BAR_COLORS_CUBICAL)) {
      expect(boot, hex).toContain(`"${hex}"`);
      expect(cub, hex).toContain(`--app-bar-bg: ${hex};`);
    }
  });

  it("light and dark bar colours are the app-bar surface tokens", () => {
    expect(tokens).toMatch(/--app-bar-bg: var\(--surface-2\);/);
    expect(tokens).toMatch(/--gray-50: #f7f8fa;/);
    expect(tokens).toMatch(/--gray-850: #252a30;/);
    expect(APP_BAR_COLORS.light).toBe("#f7f8fa");
    expect(APP_BAR_COLORS.dark).toBe("#252a30");
  });
});

describe("manifest colours", () => {
  it("theme_color and background_color are the light app bar colour, as the index.html meta", () => {
    const index = readFileSync(resolve(here, "../index.html"), "utf8");
    const m = buildManifest("/", tokens);
    expect(m.theme_color).toBe(APP_BAR_COLORS.light);
    expect(m.background_color).toBe(APP_BAR_COLORS.light);
    expect(index).toContain(`<meta name="theme-color" content="${APP_BAR_COLORS.light}" />`);
  });
});
