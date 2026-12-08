import { describe, expect, it } from "vitest";
import { decideBoot, safeModeUrl } from "./safe-mode-logic";

describe("decideBoot", () => {
  it("loads plugins on a normal start", () => {
    expect(decideBoot({ search: "", counter: null })).toBe("load");
    expect(decideBoot({ search: "?profile=x", counter: "1" })).toBe("load");
  });
  it("starts in safe mode for ?safe-mode, whatever the counter says", () => {
    expect(decideBoot({ search: "?safe-mode", counter: null })).toBe("safe");
    expect(decideBoot({ search: "?a=1&safe-mode=1", counter: "5" })).toBe("safe");
  });
  it("offers safe mode after two unfinished boots", () => {
    expect(decideBoot({ search: "", counter: "2" })).toBe("offer");
    expect(decideBoot({ search: "", counter: "junk" })).toBe("load");
  });
});

describe("safeModeUrl", () => {
  it("adds and removes the parameter and keeps everything else", () => {
    const on = safeModeUrl("https://postapad.example/app/?profile=ABC#x", true);
    expect(on).toContain("safe-mode=1");
    expect(on).toContain("profile=ABC");
    expect(on.endsWith("#x")).toBe(true);
    const off = safeModeUrl(on, false);
    expect(off).not.toContain("safe-mode");
    expect(off).toContain("profile=ABC");
  });
});
