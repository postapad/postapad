import { describe, expect, it } from "vitest";
import { compareVersions, notesBetween, parseReleaseInfo, parseVersion } from "./notes";

const n = (version: string) => ({ version, en: `en ${version}`, ko: `ko ${version}` });

describe("update notes", () => {
  it("parses and compares versions numerically", () => {
    expect(parseVersion("1.2.3-beta")).toEqual([1, 2, 3]);
    expect(parseVersion("x")).toBeNull();
    expect(compareVersions("0.10.0", "0.9.9")).toBeGreaterThan(0);
    expect(compareVersions("1.0.0", "1.0.0")).toBe(0);
    expect(compareVersions("0.1.0", "0.1.1")).toBeLessThan(0);
  });

  it("picks the notes after the current version up to the new one, newest first", () => {
    const all = [n("0.3.0"), n("0.2.0"), n("0.1.0"), n("0.4.0")];
    expect(notesBetween(all, "0.1.0", "0.3.0").map((x) => x.version)).toEqual(["0.3.0", "0.2.0"]);
    expect(notesBetween(all, "0.4.0", "0.4.0")).toEqual([]);
  });

  it("rejects malformed release info and drops malformed notes", () => {
    expect(parseReleaseInfo(null)).toBeNull();
    expect(parseReleaseInfo({ version: "nope", notes: [] })).toBeNull();
    const ok = parseReleaseInfo({ version: "1.0.0", notes: [n("1.0.0"), { version: "0.9.0" }] });
    expect(ok?.notes.map((x) => x.version)).toEqual(["1.0.0"]);
  });
});
