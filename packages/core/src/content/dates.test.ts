import { describe, expect, it } from "vitest";
import { setMetadataValue } from "../format/edit";
import { parseNote } from "../format/parse";
import { findDatedItems, findDatedLines, noteDates, setLineDate, setNoteLineDate } from "./dates";

const LABELS = ["긴급", "idea"];

describe("dated items", () => {
  it("models tasks, labelled lines, headings and plain lines", () => {
    const body = [
      "- [x] pay 📅 2026-12-05 ✅ 2026-12-04T10:00:00+09:00",
      "[긴급] call 🛫 2026-12-01 📅 2026-12-08",
      "~~[idea]~~ done thing 📅 2026-12-02",
      "## Release 📅 2026-12-20",
      "dentist 📅 2026-12-09",
      "",
    ].join("\n");
    const items = findDatedItems(body, LABELS);
    expect(items.map((i) => [i.kind, i.status, i.text, i.due?.time])).toEqual([
      ["task", "done", "pay", "2026-12-05"],
      ["line", "open", "[긴급] call", "2026-12-08"],
      ["line", "done", "[idea] done thing", "2026-12-02"],
      ["heading", null, "Release", "2026-12-20"],
      ["line", null, "dentist", "2026-12-09"],
    ]);
    expect(items[0]!.doneAt).toBe("2026-12-04T10:00:00+09:00");
    expect(items[0]!.checkbox).toBe(0);
    expect(items[1]!.start?.time).toBe("2026-12-01");
  });

  it("flags a mark that is not a real date", () => {
    const [d] = findDatedLines("x 📅 2026-02-30\n");
    expect(d!.due).toMatchObject({ time: "2026-02-30", valid: false });
  });

  it("ignores a mark inside a code span that crosses lines", () => {
    expect(
      findDatedLines("a `b\nc 📅 2026-12-10` d\ne 📅 2026-12-11\n").map((d) => d.line),
    ).toEqual([2]);
  });
});

describe("date edits", () => {
  it("set then clear gives the original bytes", () => {
    for (const body of ["- [ ] a\n", "- [x] a ✅ 2026-12-04\r\nb", "> q \\n", "## H  \n"]) {
      const set = setLineDate(body, 0, "due", "2026-12-10", LABELS);
      expect(set).not.toBe(body);
      expect(setLineDate(set, 0, "due", null, LABELS)).toBe(body);
    }
  });

  it("refuses an edit that would not read back", () => {
    const body = "a 📅 2026-12-01 📅 2026-12-02\n";
    expect(setLineDate(body, 0, "due", null)).toBe(body);
    expect(setLineDate("a\n", 0, "due", "2026-02-30")).toBe("a\n");
  });

  it("leaves the frontmatter and a code note alone", () => {
    const text = "---\nid: 01JFD3Q8ZK7W2N5V9XGMRT4B6C\n---\na\n";
    expect(setNoteLineDate(text, 0, "start", "2026-12-07")).toBe(
      text.replace("a\n", "a 🛫 2026-12-07\n"),
    );
    const code = "---\ncode: true\n---\na\n";
    expect(setNoteLineDate(code, 0, "due", "2026-12-07")).toBe(code);
  });
});

describe("note dates", () => {
  it("reads and writes the keys", () => {
    const text = setMetadataValue(
      "---\nid: 01JFD3Q8ZK7W2N5V9XGMRT4B6C\n---\nx\n",
      "due",
      "2026-12-10",
    );
    expect(noteDates(parseNote(text).metadata.known)).toEqual({ start: null, due: "2026-12-10" });
    expect(() => setMetadataValue(text, "due", "2026-02-30")).toThrow();
  });
});
