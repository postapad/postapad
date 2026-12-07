import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { rustTarget } from "./dist.mjs";

describe("dist rustTarget", () => {
  it("builds for the host unless POSTAPAD_RUST_TARGET names a triple", () => {
    expect(rustTarget(undefined)).toBeNull();
    expect(rustTarget("")).toBeNull();
    expect(rustTarget("x86_64-apple-darwin")).toBe("x86_64-apple-darwin");
  });
});

describe("electron-builder linux targets", () => {
  it("builds AppImage, deb and rpm for x64 under one executable name", () => {
    const yml = readFileSync(new URL("../electron-builder.yml", import.meta.url), "utf8");
    for (const t of ["AppImage", "deb", "rpm"]) {
      expect(yml).toContain(`- target: ${t}`);
    }
    expect(yml).toMatch(/executableName: postapad/);
  });
});
