import { describe, expect, it } from "vitest";
import { DEFAULT_SETTINGS, normalizeSettings } from "./schema";
import {
  clampGroupPin,
  normalizeGroupOrder,
  normalizeGroupPins,
  normalizeNoteIdList,
} from "./group-prefs";

const ID = "01ARZ3NDEKTSV4RRFFQ69G5FAV";

describe("group preferences", () => {
  it("has defaults that change nothing", () => {
    const s = normalizeSettings({});
    expect(s.groupNoteSort).toBe("title-asc");
    expect(s.groupPins).toEqual({});
    expect(s.groupLowNotes).toEqual([]);
    expect(s.noteRowMode).toBe("compact");
    expect(s.noteSortReverse).toBe(false);
    expect(DEFAULT_SETTINGS.groupNoteOrder).toEqual({});
  });
  it("keeps a valid sort and drops an unknown one", () => {
    expect(normalizeSettings({ groupNoteSort: "manual" }).groupNoteSort).toBe("manual");
    expect(normalizeSettings({ groupNoteSort: "sideways" }).groupNoteSort).toBe("title-asc");
    expect(normalizeSettings({ noteRowMode: "full" }).noteRowMode).toBe("full");
  });
  it("clamps pin priorities and drops bad entries", () => {
    expect(clampGroupPin(5000)).toBe(999);
    expect(clampGroupPin(-3)).toBe(1);
    expect(normalizeGroupPins({ a: 900, b: "x", "": 5, c: 1e9 })).toEqual({ a: 900, c: 999 });
    expect(normalizeGroupPins([1])).toEqual({});
  });
  it("keeps only valid note ids, upper-case and once", () => {
    expect(normalizeNoteIdList([ID.toLowerCase(), ID, "nope", 3])).toEqual([ID]);
    expect(normalizeGroupOrder({ g: [ID, "bad"], h: ["bad"] })).toEqual({ g: [ID] });
  });
});
