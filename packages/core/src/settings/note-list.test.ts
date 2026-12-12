import { describe, expect, it } from "vitest";
import {
  DEFAULT_SETTINGS,
  dualLayout,
  normalizeNoteListDual,
  normalizeNoteListFields,
  normalizeNoteListPanes,
  normalizeSettings,
} from "./index";

describe("dual-pane note list", () => {
  it("switches on width alone", () => {
    expect(dualLayout(260)).toBe("single");
    expect(dualLayout(559)).toBe("single");
    expect(dualLayout(560)).toBe("half");
    expect(dualLayout(759)).toBe("half");
    expect(dualLayout(760)).toBe("wide");
    expect(dualLayout(900)).toBe("wide");
    expect(dualLayout(Number.NaN)).toBe("single");
  });
  it("has the defaults the owner asked for", () => {
    const s = normalizeSettings({});
    expect(s.noteListPanes).toEqual({ left: "group", right: "all" });
    expect(s.noteListFields).toEqual(["group", "modified"]);
    expect(s.noteListDual).toBe("auto");
    expect(DEFAULT_SETTINGS.noteSortRight).toBe("modified");
  });
  it("normalizes panes, fields and the switch field by field", () => {
    expect(normalizeNoteListPanes({ left: "pinned", right: "nope" })).toEqual({
      left: "pinned",
      right: "all",
    });
    expect(normalizeNoteListPanes("x")).toEqual({ left: "group", right: "all" });
    expect(normalizeNoteListFields(["labels", "group", "group", "zzz"])).toEqual([
      "group",
      "labels",
    ]);
    expect(normalizeNoteListFields([])).toEqual([]);
    expect(normalizeNoteListFields("group")).toEqual(["group", "modified"]);
    expect(normalizeNoteListDual("off")).toBe("off");
    expect(normalizeNoteListDual("sometimes")).toBe("auto");
  });
  it("keeps valid values through normalizeSettings", () => {
    const s = normalizeSettings({
      noteListPanes: { left: "recent", right: "pinned" },
      noteListFields: ["created"],
      noteListDual: "off",
      noteSortRight: "title",
      noteSortRightReverse: true,
      sidebarWidth: 800,
    });
    expect(s.noteListPanes).toEqual({ left: "recent", right: "pinned" });
    expect(s.noteListFields).toEqual(["created"]);
    expect(s.noteListDual).toBe("off");
    expect(s.noteSortRight).toBe("title");
    expect(s.noteSortRightReverse).toBe(true);
    expect(s.sidebarWidth).toBe(800);
  });
});
