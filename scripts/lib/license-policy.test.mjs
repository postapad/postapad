import { describe, expect, it } from "vitest";
import { isLicenseAllowed, parseLicenseExpression, readLicenseField } from "./license-policy.mjs";

describe("isLicenseAllowed", () => {
  it.each(["MIT", "ISC", "BSD-2-Clause", "BSD-3-Clause", "Apache-2.0", "0BSD", "OFL-1.1"])(
    "allows %s",
    (id) => expect(isLicenseAllowed(id)).toBe(true),
  );

  it.each([
    "GPL-3.0",
    "AGPL-3.0-only",
    "LGPL-2.1-only",
    "MPL-2.0",
    "CC-BY-4.0",
    "BlueOak-1.0.0",
    "Unlicense",
    "CC0-1.0",
    "Python-2.0",
    "GPL-2.0+",
    "SEE LICENSE IN LICENSE.md",
    "",
    "  ",
  ])("rejects %j", (expr) => expect(isLicenseAllowed(expr)).toBe(false));

  it("matches ids case-insensitively", () => {
    expect(isLicenseAllowed("mit")).toBe(true);
    expect(isLicenseAllowed("apache-2.0")).toBe(true);
  });

  it("OR passes if any branch is allowed", () => {
    expect(isLicenseAllowed("MIT OR GPL-3.0")).toBe(true);
    expect(isLicenseAllowed("GPL-3.0 OR MIT")).toBe(true);
    expect(isLicenseAllowed("GPL-3.0 OR AGPL-3.0-only")).toBe(false);
  });

  it("AND requires every part to be allowed", () => {
    expect(isLicenseAllowed("MIT AND ISC")).toBe(true);
    expect(isLicenseAllowed("MIT AND GPL-3.0")).toBe(false);
  });

  it("AND binds tighter than OR", () => {
    expect(isLicenseAllowed("GPL-3.0 AND MIT OR ISC")).toBe(true);
    expect(isLicenseAllowed("GPL-3.0 AND (MIT OR ISC)")).toBe(false);
    expect(isLicenseAllowed("(GPL-3.0 OR MIT) AND ISC")).toBe(true);
  });

  it("fails closed on WITH exceptions and malformed expressions", () => {
    expect(isLicenseAllowed("Apache-2.0 WITH LLVM-exception")).toBe(false);
    expect(isLicenseAllowed("(MIT OR ISC")).toBe(false);
    expect(isLicenseAllowed("MIT OR")).toBe(false);
    expect(isLicenseAllowed("OR MIT")).toBe(false);
    expect(isLicenseAllowed("MIT ISC")).toBe(false);
  });

  it("honours a custom allowlist", () => {
    expect(isLicenseAllowed("MIT", ["ISC"])).toBe(false);
    expect(isLicenseAllowed("ISC", ["ISC"])).toBe(true);
  });
});

describe("parseLicenseExpression", () => {
  it("throws on syntax errors", () => {
    expect(() => parseLicenseExpression("MIT OR")).toThrow();
    expect(() => parseLicenseExpression("(MIT")).toThrow();
    expect(() => parseLicenseExpression("")).toThrow();
  });
});

describe("readLicenseField", () => {
  it("reads string, object and legacy array forms", () => {
    expect(readLicenseField({ license: "MIT" })).toBe("MIT");
    expect(readLicenseField({ license: { type: "ISC" } })).toBe("ISC");
    expect(readLicenseField({ licenses: [{ type: "MIT" }, { type: "ISC" }] })).toBe(
      "(MIT) AND (ISC)",
    );
  });

  it("returns null when no license is declared", () => {
    expect(readLicenseField({})).toBeNull();
    expect(readLicenseField({ license: "  " })).toBeNull();
    expect(readLicenseField(null)).toBeNull();
  });
});
