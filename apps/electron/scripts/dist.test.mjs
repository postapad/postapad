import { describe, expect, it } from "vitest";
import { rustTarget } from "./dist.mjs";

describe("dist rustTarget", () => {
  it("builds for the host unless POSTAPAD_RUST_TARGET names a triple", () => {
    expect(rustTarget(undefined)).toBeNull();
    expect(rustTarget("")).toBeNull();
    expect(rustTarget("x86_64-apple-darwin")).toBe("x86_64-apple-darwin");
  });
});
