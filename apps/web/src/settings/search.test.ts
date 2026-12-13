import { describe, expect, it } from "vitest";
import { foldText, matchRanges, planPanel, queryTerms, type SearchPanel } from "./search";

const editor: SearchPanel = {
  label: "Editor",
  sections: [
    {
      title: "Editor",
      items: [
        { kind: "unit", text: "Editor view Markdown source Formatted (live preview)" },
        { kind: "unit", text: "Record resolve time" },
        { kind: "note", text: "When you check a box the date and time are written next to it." },
        { kind: "unit", text: "Draw formulas written as $...$ as math" },
        { kind: "note", text: "Text between $ signs is drawn as a formula." },
      ],
    },
  ],
};

const notes: SearchPanel = {
  label: "Notes and windows",
  sections: [
    {
      title: "Notes and windows",
      items: [
        { kind: "head", text: "Windows" },
        { kind: "unit", text: "Notes in their own window" },
        { kind: "head", text: "Reminders" },
        { kind: "unit", text: "Remind me of due dates" },
        { kind: "note", text: "On this device only." },
        { kind: "unit", text: "Show the item text in reminders" },
      ],
    },
  ],
};

describe("queryTerms / foldText", () => {
  it("splits on spaces, lowercases and drops empty words", () => {
    expect(queryTerms("  Dark   THEME ")).toEqual(["dark", "theme"]);
    expect(queryTerms("   ")).toEqual([]);
  });
  it("folds full-width letters and keeps Korean as typed", () => {
    expect(foldText("ＡＢＣ")).toBe("abc");
    expect(queryTerms("테마 설정")).toEqual(["테마", "설정"]);
  });
});

describe("planPanel", () => {
  it("shows a setting together with its note when the note matches", () => {
    const p = planPanel(editor, queryTerms("date"));
    expect(p.hits).toBe(1);
    expect(p.sections[0]?.items).toEqual([false, true, true, false, false]);
  });

  it("shows the notes of a setting whose label matches", () => {
    const p = planPanel(editor, queryTerms("math"));
    expect(p.sections[0]?.items).toEqual([false, false, false, true, true]);
  });

  it("matches option names", () => {
    expect(planPanel(editor, queryTerms("live preview")).sections[0]?.items[0]).toBe(true);
  });

  it("needs every word, which may come from the category name", () => {
    expect(planPanel(editor, queryTerms("editor formula")).hits).toBe(1);
    expect(planPanel(editor, queryTerms("formula window")).hits).toBe(0);
  });

  it("uses the category name only when no setting matches on its own", () => {
    // "editor" is in the "Editor view" label: only that setting shows, not the whole category.
    const own = planPanel(editor, queryTerms("editor"));
    expect(own.hits).toBe(1);
    expect(own.sections[0]?.items).toEqual([true, false, false, false, false]);
    // "notes" appears in no setting of this panel, so the category name brings everything.
    const byName = planPanel(notes, queryTerms("notes and"));
    expect(byName.hits).toBe(3);
  });

  it("keeps a subheading over its matches and hides empty ones", () => {
    const p = planPanel(notes, queryTerms("remind"));
    expect(p.hits).toBe(2);
    expect(p.sections[0]?.items).toEqual([false, false, true, true, true, true]);
  });

  it("shows every setting under a subheading that matches", () => {
    const q = planPanel(notes, queryTerms("reminders"));
    expect(q.sections[0]?.items).toEqual([false, false, true, true, true, true]);
  });

  it("reports no hits and no shown section when nothing matches", () => {
    const p = planPanel(editor, queryTerms("zzz"));
    expect(p.hits).toBe(0);
    expect(p.sections[0]?.shown).toBe(false);
  });

  it("treats a note with no setting before it as its own group", () => {
    const p = planPanel(
      {
        label: "AI",
        sections: [{ title: "AI", items: [{ kind: "note", text: "Keys stay here" }] }],
      },
      queryTerms("keys"),
    );
    expect(p.hits).toBe(1);
  });
});

describe("matchRanges", () => {
  it("finds every word, case-insensitively, and merges overlaps", () => {
    expect(matchRanges("Dark theme, dark", ["dark"])).toEqual([
      [0, 4],
      [12, 16],
    ]);
    expect(matchRanges("Reminders", ["remind", "minder"])).toEqual([[0, 8]]);
  });
  it("finds full-width text", () => {
    expect(matchRanges("ＡＩ settings", ["ai"])).toEqual([[0, 2]]);
  });
  it("returns nothing when lowercasing changes the length", () => {
    expect(matchRanges("İstanbul", ["i"])).toEqual([]);
  });
});
