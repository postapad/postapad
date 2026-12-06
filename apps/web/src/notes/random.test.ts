import { describe, expect, it } from "vitest";
import { pickRandom, randomCandidates } from "./random";
import type { NoteEntry } from "./model";

const entry = (id: string, patch: Partial<NoteEntry> = {}): NoteEntry =>
  ({ id, trashedAt: null, archived: false, ...patch }) as NoteEntry;

describe("randomCandidates", () => {
  it("skips trashed, archived and the selected note", () => {
    const list = [
      entry("A"),
      entry("B", { trashedAt: 1 }),
      entry("C", { archived: true }),
      entry("D"),
    ];
    expect(randomCandidates(list, "D").map((e) => e.id)).toEqual(["A"]);
    expect(randomCandidates(list, null).map((e) => e.id)).toEqual(["A", "D"]);
  });

  it("is empty when nothing else can be opened", () => {
    expect(randomCandidates([entry("A")], "A")).toEqual([]);
  });
});

describe("pickRandom", () => {
  it("returns undefined for an empty list", () => {
    const none = pickRandom<string>([], () => 0.5);
    expect(none).toBeUndefined();
  });

  it("maps the injected number uniformly onto the list", () => {
    const items = ["x", "y", "z"];
    expect(pickRandom(items, () => 0)).toBe("x");
    expect(pickRandom(items, () => 0.34)).toBe("y");
    expect(pickRandom(items, () => 0.99)).toBe("z");
  });

  it("never runs past the end even at the top of the range", () => {
    expect(pickRandom(["only"], () => 0.9999999)).toBe("only");
  });
});
