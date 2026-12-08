import { describe, expect, it } from "vitest";
import { encodeUtf8 } from "../common";
import type { Ulid } from "../../format/types";
import type { ConvertContext, SourceFile } from "../types";
import { parseCsv } from "./csv";
import { parseNotionDate, parseNotionDateValue } from "./dates";
import { notionImporter } from "./index";

const H1 = "0123456789abcdef0123456789abcdef";
const H2 = "fedcba9876543210fedcba9876543210";

function ctx(extra: Partial<ConvertContext> = {}): ConvertContext {
  let n = 0;
  return {
    now: 1796691600000,
    offsetMinutes: 540,
    newId: () => `01JFD3Q8ZK7W2N5V9XGMRT4B${String(10 + ++n)}` as Ulid,
    ...extra,
  };
}

const file = (path: string, text: string): SourceFile => ({ path, bytes: encodeUtf8(text) });

describe("parseCsv", () => {
  it("reads quoted fields with commas, quotes and line breaks", () => {
    expect(parseCsv('﻿a,b\r\n"x, ""y""","l1\nl2"\r\n')).toEqual([
      ["a", "b"],
      ['x, "y"', "l1\nl2"],
    ]);
  });
  it("keeps empty cells and skips blank lines and the final break", () => {
    expect(parseCsv("a,b,c\n1,,3\n\n,,\n")).toEqual([
      ["a", "b", "c"],
      ["1", "", "3"],
      ["", "", ""],
    ]);
  });
  it("tolerates an unterminated quote", () => {
    expect(parseCsv('a\n"open')).toEqual([["a"], ["open"]]);
  });
});

describe("parseNotionDate", () => {
  it("converts dates, times and ranges", () => {
    expect(parseNotionDate("December 5, 2026", 540)).toBe("2026-12-05");
    expect(parseNotionDate("December 5, 2026 3:00 PM", 540)).toBe("2026-12-05T15:00:00+09:00");
    expect(parseNotionDate("December 5, 2026 12:30 AM", 0)).toBe("2026-12-05T00:30:00+00:00");
    expect(parseNotionDateValue("May 1, 2026 → May 3, 2026", 0)).toEqual([
      "2026-05-01",
      "2026-05-03",
    ]);
  });
  it("rejects what is not a date", () => {
    expect(parseNotionDate("February 30, 2026", 0)).toBeNull();
    expect(parseNotionDate("2026-12-05", 0)).toBeNull();
    expect(parseNotionDate("Smarch 1, 2026", 0)).toBeNull();
    expect(parseNotionDateValue("May 1, 2026 → soon", 0)).toBeNull();
  });
});

describe("notion importer", () => {
  it("is implemented", () => {
    expect(notionImporter.implemented).toBe(true);
  });

  it("uses the _all csv and skips the plain one", () => {
    const csv = "Name,Due\nA,December 1, 2026\n";
    const r = notionImporter.convert(
      [file(`DB ${H1}.csv`, csv), file(`DB ${H1}_all.csv`, csv)],
      ctx(),
    );
    expect(r.notes).toHaveLength(1);
    expect(r.report.skipped).toEqual([{ path: `DB ${H1}.csv`, reason: "unsupported-type" }]);
  });

  it("respects the chosen due column and null", () => {
    const csv = "Name,Due,Review\nA,December 1, 2026,December 2, 2026\n".replace(
      "December 1, 2026,December 2, 2026",
      '"December 1, 2026","December 2, 2026"',
    );
    const f = [file(`DB ${H1}.csv`, csv)];
    const def = notionImporter.convert(f, ctx()).notes[0]?.text ?? "";
    expect(def).toContain("due: 2026-12-01\n");
    expect(def).toContain('notion-review: "2026-12-02"\n');
    const chosen = notionImporter.convert(f, ctx({ notionDueColumn: "Review" })).notes[0]?.text;
    expect(chosen).toContain("due: 2026-12-02\n");
    expect(chosen).toContain('notion-due: "2026-12-01"\n');
    const none = notionImporter.convert(f, ctx({ notionDueColumn: null })).notes[0]?.text;
    expect(none).not.toContain("\ndue:");
  });

  it("matches rows to pages and keeps a page that no row claims", () => {
    const r = notionImporter.convert(
      [
        file(`DB ${H1}.csv`, 'Name,Tags\nOne,"a, b"\nTwo,\n'),
        file(`DB ${H1}/One ${H2}.md`, "# One\n\nStatus: x\n"),
        file(`DB ${H1}/Stray ${H2}.md`, "# Stray\n"),
      ],
      ctx(),
    );
    expect(r.notes.map((n) => n.sourcePath)).toEqual([
      `DB ${H1}/One ${H2}.md`,
      `DB ${H1}/Stray ${H2}.md`,
      `DB ${H1}.csv#row-2`,
    ]);
    expect(r.notes[0]?.text).toContain("topics: [a, b]\n");
    expect(r.notes[2]?.text).toContain("title: Two\n");
  });

  it("attaches a file once per note, counts duplicates and keeps inline links", () => {
    const img = { path: "pic.png", bytes: Uint8Array.of(1, 2, 3) };
    const r = notionImporter.convert(
      [
        file(`A ${H1}.md`, "# A\n\n![x](pic.png)\n\ntext ![y](pic.png) and ![z](gone.png)\n"),
        file(`B ${H2}.md`, "# B\n\n![x](pic.png)\n"),
        img,
        { path: "loose.pdf", bytes: Uint8Array.of(9) },
      ],
      ctx(),
    );
    expect(r.notes[0]?.text).toContain("\n![[pic.png]]\n");
    expect(r.notes[0]?.text).toContain("text ![y](pic.png) and ![z](gone.png)");
    expect(r.notes[0]?.attachments).toHaveLength(1);
    expect(r.notes[2]?.text).toContain("title: Other files\n");
    expect(r.notes[2]?.text.endsWith("![[loose.pdf]]\n")).toBe(true);
    expect(r.report.lossy).toEqual({
      "image-link-kept": 1,
      "missing-attachment": 1,
      "attachment-duplicated": 1,
      "unreferenced-attachment": 1,
    });
  });

  it("leaves code alone and skips unreadable files and dot folders", () => {
    const r = notionImporter.convert(
      [
        file(`C ${H1}.md`, "# C\n\n```\n[a](Missing%20" + H2 + ".md)\n```\n\n`[b](x.md)`\n"),
        { path: `Bad ${H2}.md`, bytes: Uint8Array.of(0xff, 0xfe) },
        file(`.hidden/Z ${H2}.md`, "# Z\n"),
      ],
      ctx(),
    );
    expect(r.notes).toHaveLength(1);
    expect(r.report.lossy).toEqual({});
    expect(r.report.skipped).toEqual([
      { path: `.hidden/Z ${H2}.md`, reason: "ignored-folder" },
      { path: `Bad ${H2}.md`, reason: "invalid-utf8" },
    ]);
  });
});
