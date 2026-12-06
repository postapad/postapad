import { describe, expect, it } from "vitest";
import { profileUrl } from "./commands";

describe("profileUrl", () => {
  it("adds the profile and drops the old search and hash", () => {
    expect(
      profileUrl("01ARZ3NDEKTSV4RRFFQ69G5FAV", "https://x.test/app/?profile=OTHER&q=1#n"),
    ).toBe("https://x.test/app/?profile=01ARZ3NDEKTSV4RRFFQ69G5FAV");
  });
  it("leaves the default profile without a parameter", () => {
    expect(profileUrl("default", "https://x.test/app/?profile=OTHER")).toBe("https://x.test/app/");
  });
});
