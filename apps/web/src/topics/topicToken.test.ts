import { describe, expect, it } from "vitest";
import { replaceToken, tokenAt } from "./topicToken";

describe("tokenAt", () => {
  it("finds the segment at the caret and the other topics", () => {
    const tok = tokenAt("alpha, Be", 9);
    expect(tok.query).toBe("Be");
    expect([...tok.others]).toEqual(["alpha"]);
    const mid = tokenAt("alpha, Be, gamma", 8);
    expect(mid.query).toBe("Be");
    expect([...mid.others].sort()).toEqual(["alpha", "gamma"]);
  });
  it("handles an empty field and a caret right after a comma", () => {
    expect(tokenAt("", 0).query).toBe("");
    expect(tokenAt("a,", 2).query).toBe("");
  });
});

describe("replaceToken", () => {
  it("replaces the last segment and leaves the caret after a comma", () => {
    const v = "alpha, Be";
    expect(replaceToken(v, tokenAt(v, 9), "Beta")).toEqual({ text: "alpha, Beta, ", caret: 13 });
  });
  it("replaces a middle segment without doubling commas", () => {
    const v = "a, Be, c";
    const r = replaceToken(v, tokenAt(v, 5), "Beta");
    expect(r.text).toBe("a, Beta, c");
    expect(r.text.slice(r.caret)).toBe(" c");
  });
  it("works on the first segment", () => {
    expect(replaceToken("Be", tokenAt("Be", 2), "Beta").text).toBe("Beta, ");
  });
});
