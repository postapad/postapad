import { describe, expect, it } from "vitest";
import {
  AUTO_TITLE_MIN_CHARS,
  acceptInBody,
  applyTextEdits,
  changedALot,
  cleanTitle,
  cleanTitles,
  isAutoTitleCandidate,
  lacksProperTitle,
  parseTitles,
  skillSystem,
  titleBaseMatches,
  titleEdits,
  titleState,
  TITLE_FORMAT,
  type AiChatResult,
} from "../index";

const res = (text: string, stop: AiChatResult["stop"] = "end"): AiChatResult => ({
  model: "m",
  text,
  thinking: "",
  stop,
  usage: null,
});
const LONG =
  "Yesterday we talked about the budget for next year and agreed to hire two more people in spring.";

describe("titleState: what counts as a proper title", () => {
  it("a frontmatter title is one", () => {
    expect(titleState(`---\ntitle: Trip\n---\n${LONG}\n`)).toEqual({
      state: "titled",
      source: "property",
    });
  });
  it("a blank frontmatter title is not", () => {
    expect(lacksProperTitle(`---\ntitle: "  "\n---\n${LONG}\n`)).toBe(true);
  });
  it("a first heading is one, whatever follows", () => {
    expect(titleState(`## Plan\n\n${LONG}`)).toEqual({ state: "titled", source: "heading" });
  });
  it("a short plain first line is one", () => {
    expect(titleState(`Shopping list\n\n- milk\n- eggs\n`)).toEqual({
      state: "titled",
      source: "line",
    });
    expect(titleState("회의 메모\n내용")).toEqual({ state: "titled", source: "line" });
  });
  it("a long first sentence is not", () => {
    expect(titleState(LONG)).toEqual({ state: "untitled", reason: "long-line" });
  });
  it("a short first line that ends like a sentence is not", () => {
    expect(lacksProperTitle("Call Kim tomorrow.\nAnd then more.")).toBe(true);
    expect(lacksProperTitle("정말 좋은 하루였다.\n오늘은")).toBe(true);
  });
  it("a list item, a quote, a table or code first is not", () => {
    expect(titleState("- buy milk\n- eggs")).toEqual({ state: "untitled", reason: "item" });
    expect(titleState("- [ ] buy milk")).toEqual({ state: "untitled", reason: "item" });
    expect(titleState("> quoted\n")).toEqual({ state: "untitled", reason: "item" });
    expect(titleState("```\ncode\n```")).toEqual({ state: "untitled", reason: "other" });
    expect(titleState("| a | b |\n| - | - |\n| 1 | 2 |")).toEqual({
      state: "untitled",
      reason: "other",
    });
  });
  it("an empty heading is not", () => {
    expect(titleState("#\n\ntext")).toEqual({ state: "untitled", reason: "other" });
  });
  it("an empty note is untitled but has too little content for the automatic mode", () => {
    expect(titleState("")).toEqual({ state: "untitled", reason: "empty" });
    expect(titleState("\n  \n")).toEqual({ state: "untitled", reason: "empty" });
    expect(isAutoTitleCandidate("")).toBe(false);
  });
  it("a code note is left alone", () => {
    expect(
      titleState("---\ncode: true\n---\nconst a = 1; const b = 2; const c = 3; const d = 4;"),
    ).toEqual({
      state: "code",
    });
    expect(lacksProperTitle("---\ncode: js\n---\nx")).toBe(false);
  });
});

describe("isAutoTitleCandidate", () => {
  it("needs an untitled note with enough content", () => {
    expect(isAutoTitleCandidate(LONG)).toBe(true);
    expect(isAutoTitleCandidate("Short thought that goes on, but not much.")).toBe(true);
    expect(isAutoTitleCandidate("Hi there.")).toBe(false);
    expect(isAutoTitleCandidate(`# Title\n${LONG}`)).toBe(false);
    expect(LONG.replace(/\s/g, "").length).toBeGreaterThan(AUTO_TITLE_MIN_CHARS);
  });
  it("counts Korean characters one each", () => {
    expect(
      isAutoTitleCandidate(
        "어제 예산 회의에서 내년 봄에 두 명을 더 뽑기로 정했다는 이야기를 했다.",
      ),
    ).toBe(true);
  });
});

describe("changedALot", () => {
  it("is true only for a large relative and absolute change", () => {
    expect(changedALot(100, 120)).toBe(false);
    expect(changedALot(100, 170)).toBe(true);
    expect(changedALot(1000, 1100)).toBe(false);
    expect(changedALot(1000, 1500)).toBe(true);
    expect(changedALot(100, 20)).toBe(true);
    expect(changedALot(40, 90)).toBe(false);
  });
});

describe("cleanTitle", () => {
  it("removes quotes, markers, labels and the trailing period", () => {
    expect(cleanTitle('"Budget plan."')).toBe("Budget plan");
    expect(cleanTitle("“다음 해 예산 계획”")).toBe("다음 해 예산 계획");
    expect(cleanTitle("# Heading")).toBe("Heading");
    expect(cleanTitle("1. First idea")).toBe("First idea");
    expect(cleanTitle("- Idea")).toBe("Idea");
    expect(cleanTitle("Title: Budget")).toBe("Budget");
    expect(cleanTitle("제목: 예산")).toBe("예산");
    expect(cleanTitle("`code`")).toBe("code");
  });
  it("makes one line", () => {
    expect(cleanTitle("a\n  b\tc")).toBe("a b c");
  });
  it("refuses an empty or too long title", () => {
    expect(cleanTitle('""')).toBe("");
    expect(cleanTitle("x".repeat(81))).toBe("");
    expect(cleanTitle("x".repeat(80))).toHaveLength(80);
  });
  it("keeps a question mark", () => {
    expect(cleanTitle("What next?")).toBe("What next?");
  });
});

describe("cleanTitles", () => {
  it("drops duplicates and unusable ones and keeps three", () => {
    expect(cleanTitles(["A", "a", '""', "B", "C", "D"])).toEqual(["A", "B", "C"]);
  });
});

describe("parseTitles", () => {
  const ctx = { noteId: "N1", noteText: LONG };
  it("reads the JSON answer: the main title and alternatives", () => {
    const d = parseTitles(
      res('{"title":"Hiring plan","alternatives":["Budget talk","Spring hires"]}'),
      ctx,
    );
    expect(d).toMatchObject({
      kind: "title",
      noteId: "N1",
      titles: ["Hiring plan", "Budget talk", "Spring hires"],
    });
    expect(titleBaseMatches(LONG, (d as { base: string }).base)).toBe(true);
    expect(titleBaseMatches(LONG + "x", (d as { base: string }).base)).toBe(false);
  });
  it("accepts a fenced answer", () => {
    const d = parseTitles(res('```json\n{"title":"예산 회의","alternatives":[]}\n```'), ctx);
    expect(d).toMatchObject({ titles: ["예산 회의"] });
  });
  it("falls back to the lines of a plain answer", () => {
    const d = parseTitles(res('1. "Hiring plan"\n2. Budget talk\n- Spring hires'), ctx);
    expect(d).toMatchObject({ titles: ["Hiring plan", "Budget talk", "Spring hires"] });
  });
  it("fails on an empty, cut off or refused answer", () => {
    expect(() => parseTitles(res(""), ctx)).toThrow();
    expect(() => parseTitles(res('{"title":"A"}', "max-tokens"), ctx)).toThrow(/cut off/);
    expect(() => parseTitles(res('{"title":"A"}', "refusal"), ctx)).toThrow(/refused/);
    expect(() => parseTitles(res('{"title":"","alternatives":[]}'), ctx)).toThrow();
  });
});

describe("prompt building", () => {
  it("appends the fixed format after the editable prompt", () => {
    expect(skillSystem("Write a title.", "English", TITLE_FORMAT)).toBe(
      `Write a title.\n\n${TITLE_FORMAT}`,
    );
  });
});

describe("titleEdits", () => {
  const apply = (body: string, title: string): string => {
    const r = applyTextEdits(body, titleEdits(body, title));
    if (!r.ok) throw new Error(r.reason);
    return r.text;
  };
  it("puts a heading first and keeps the note's line break", () => {
    expect(apply("Some long text here.\nMore.", "Plan")).toBe(
      "# Plan\n\nSome long text here.\nMore.",
    );
    expect(apply("Text.\r\nMore.", "Plan")).toBe("# Plan\r\n\r\nText.\r\nMore.");
  });
  it("puts it above leading blank lines and in an empty note", () => {
    expect(apply("\n\nText.", "Plan")).toBe("# Plan\n\n\n\nText.");
    expect(apply("", "Plan")).toBe("# Plan\n");
  });
  it("replaces the text of a first heading and keeps its level and closing marks", () => {
    expect(apply("# Old\n\nText", "New")).toBe("# New\n\nText");
    expect(apply("## Old ##\nText", "New")).toBe("## New ##\nText");
    expect(apply("\n  ### Old\nText", "New")).toBe("\n  ### New\nText");
    expect(apply("#\nText", "New")).toBe("# New\nText");
  });
  it("cleans the title first and refuses an unusable one", () => {
    expect(apply("Text", '"Plan."')).toBe("# Plan\n\nText");
    expect(titleEdits("Text", "  ")).toEqual([]);
  });
  it("is checked against the base like any text edit", () => {
    const body = "Text";
    const edits = titleEdits(body, "Plan");
    const base = "x";
    expect(acceptInBody(body, { base, edits })).toMatchObject({ ok: false, reason: "stale" });
  });
});
