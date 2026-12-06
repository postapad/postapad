import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { LOGO_COLORS, LOGO_SHAPES, logoMarkSvg } from "../src/brand/logo-geometry";

const read = (p: string): string => readFileSync(new URL(p, import.meta.url), "utf8");

describe("logo geometry", () => {
  it("is the source of the committed icon.svg", () => {
    const svg = read("../public/icons/icon.svg");
    expect(svg).toContain(logoMarkSvg());
    expect(svg).toContain(`fill="${LOGO_COLORS.tile}"`);
    expect(svg).toContain(`rx="${String(LOGO_SHAPES.tileRadius)}"`);
  });

  it("is rendered by the inline mark from the same constants", () => {
    const tsx = read("../src/brand/LogoMark.tsx");
    expect(tsx).toContain("LOGO_SHAPES");
    expect(tsx).not.toMatch(/d="M\d/);
  });
});
