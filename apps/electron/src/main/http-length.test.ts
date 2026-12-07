import { describe, expect, it } from "vitest";
import { plainContentLength } from "./http-length";

const headers = (h: Record<string, string>) => ({
  get: (name: string) => h[name.toLowerCase()] ?? null,
});

describe("plainContentLength", () => {
  it("is the header for a body without an encoding", () => {
    expect(plainContentLength(headers({ "content-length": "63826" }))).toBe(63826);
    expect(
      plainContentLength(headers({ "content-length": "12", "content-encoding": "identity" })),
    ).toBe(12);
    expect(plainContentLength(headers({ "content-length": "0" }))).toBe(0);
  });

  it("is null for an encoded body (the header counts the compressed bytes)", () => {
    expect(
      plainContentLength(headers({ "content-length": "20451", "content-encoding": "gzip" })),
    ).toBeNull();
    expect(
      plainContentLength(headers({ "content-length": "20451", "content-encoding": "br" })),
    ).toBeNull();
    expect(
      plainContentLength(headers({ "content-length": "1", "content-encoding": "gzip, identity" })),
    ).toBeNull();
  });

  it("is null without a usable header", () => {
    expect(plainContentLength(headers({}))).toBeNull();
    expect(plainContentLength(headers({ "content-length": "abc" }))).toBeNull();
    expect(plainContentLength(headers({ "content-length": "-1" }))).toBeNull();
    expect(plainContentLength(headers({ "content-length": "1e3" }))).toBeNull();
  });
});
