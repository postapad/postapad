import { describe, expect, it } from "vitest";
import {
  collisionKey,
  createdDate,
  cutToBytes,
  fileNameFor,
  fileNameForNote,
  id8,
  resolveCollision,
  sanitizeTitle,
} from "./filename";
import { parseNote } from "./parse";
import { utf8Length } from "./utf8";
import { nameKey } from "../storage/validate";

const ID = "01JFE0A1B2C3D4E5F6G7H8J9KM";

describe("sanitizeTitle", () => {
  it("fits about 33 Korean syllables in 100 bytes", () => {
    const out = sanitizeTitle("가".repeat(50));
    expect(Array.from(out)).toHaveLength(33);
    expect(utf8Length(out)).toBe(99);
  });
  it("drops an emoji ZWJ family whole", () => {
    const family = "👨‍👩‍👧";
    const out = sanitizeTitle("a".repeat(85) + family);
    expect(out).toBe("a".repeat(85));
  });
  it("keeps a base letter with its combining marks", () => {
    const out = sanitizeTitle("a".repeat(98) + "é̂");
    expect(out).toBe("a".repeat(98));
  });
  it("cuts a single over-long cluster at a code point", () => {
    const out = sanitizeTitle("x" + "́".repeat(80));
    expect(utf8Length(out)).toBeLessThanOrEqual(100);
    expect(out.startsWith("x́")).toBe(true);
  });
  it("is idempotent", () => {
    for (const t of ["a:b", " con ", "가".repeat(60), "x.y.", "NUL.old"]) {
      expect(sanitizeTitle(sanitizeTitle(t))).toBe(sanitizeTitle(t));
    }
  });
});

describe("cutToBytes", () => {
  it("returns short text unchanged", () => {
    expect(cutToBytes("abc", 5)).toBe("abc");
  });
  it("cuts at a grapheme boundary", () => {
    expect(cutToBytes("ab🇰🇷", 5)).toBe("ab");
  });
  it("falls back to code points when the first cluster is too long", () => {
    expect(cutToBytes("é́́́", 5)).toBe("é́");
  });
});

describe("collisionKey", () => {
  it("folds case, NFC, ı/I", () => {
    expect(collisionKey("I")).toBe(collisionKey("ı"));
    expect(collisionKey("Straße")).toBe(collisionKey("STRASSE"));
    expect(collisionKey("가".normalize("NFD"))).toBe(collisionKey("가"));
  });
  it("keeps ẞ apart from ss", () => {
    expect(collisionKey("ẞ")).not.toBe(collisionKey("ss"));
  });
  it("is the key storage uses", () => {
    expect(nameKey).toBe(collisionKey);
  });
});

describe("fileNameFor", () => {
  const base = { title: "Plan", id: ID, created: "2026-12-06T08:00:00+09:00" };
  it("covers every strategy", () => {
    expect(fileNameFor(base, "title")).toBe("Plan.md");
    expect(fileNameFor(base, "title-id")).toBe("Plan--G7H8J9KM.md");
    expect(fileNameFor(base, "date-title")).toBe("2026-12-06 Plan.md");
    expect(fileNameFor(base, "id")).toBe(`${ID}.md`);
    expect(id8(ID)).toBe("G7H8J9KM");
  });
  it("uses Untitled for an empty title", () => {
    expect(fileNameFor({ ...base, title: "" }, "title")).toBe("Untitled.md");
  });
  it("falls back to the modified date when created is invalid", () => {
    const modified = new Date(2026, 0, 2, 12);
    expect(fileNameFor({ ...base, created: "nope", modified }, "date-title")).toBe(
      "2026-01-02 Plan.md",
    );
    expect(fileNameFor({ ...base, created: "2026-02-30T00:00:00Z" }, "date-title")).toBe("Plan.md");
  });
  it("names a parsed note by its display title", () => {
    const note = parseNote(`---\nid: ${ID}\n---\n# Hello: world\n`);
    expect(fileNameForNote(note, "title-id")).toBe("Hello- world--G7H8J9KM.md");
  });
});

describe("createdDate", () => {
  it("validates the calendar", () => {
    expect(createdDate("2028-02-29T00:00:00Z")).toBe("2028-02-29");
    expect(createdDate("2027-02-29T00:00:00Z")).toBeNull();
    expect(createdDate(undefined)).toBeNull();
  });
});

describe("resolveCollision", () => {
  it("skips taken numbers and ignores the own file", () => {
    expect(resolveCollision("A.md", ["a.md", "A (2).md"])).toBe("A (3).md");
    expect(resolveCollision("A.md", ["a.md"], "a.md")).toBe("A.md");
  });
  it("suffixes a name without .md at the end", () => {
    expect(resolveCollision("A", ["a"])).toBe("A (2)");
  });
});
