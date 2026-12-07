import { describe, expect, it } from "vitest";
import { formatMetadataValue, setMetadataValue } from "../format/edit";
import { parseNote } from "../format/parse";
import { addNoteLabel, resolveNoteLabel, toggleNoteCheckbox } from "./edit";
import { setNoteLineDate } from "./dates";
import {
  findLabels,
  noteLabelSet,
  noteLocalLabels,
  withLocalLabel,
  withoutLocalLabel,
} from "./labels";

const note = (yaml: string, body: string) => `---\n${yaml}\n---\n${body}`;

describe("note-local labels (FORMAT.md 3.3, 6.2)", () => {
  it("keeps the key as written and reads only usable, unique NFC names", () => {
    const n = parseNote(note('labels: [draft, " pad", "", "a]b", draft, 확인]', "x\n"));
    expect(n.metadata.known.labels).toEqual(["draft", " pad", "", "a]b", "draft", "확인"]);
    expect(noteLocalLabels(n.metadata.known)).toEqual(["draft", "확인"]);
    const nfd = parseNote(note(`labels:\n  - ${"확인".normalize("NFD")}`, ""));
    expect(noteLocalLabels(nfd.metadata.known)).toEqual(["확인"]);
  });

  it("treats a non-string entry or a scalar as an invalid value", () => {
    for (const yaml of ["labels: [a, 3]", "labels: draft", "labels: {a: b}"]) {
      const n = parseNote(note(yaml, ""));
      expect(n.metadata.invalidKeys).toEqual(["labels"]);
      expect(noteLocalLabels(n.metadata.known)).toEqual([]);
    }
  });

  it("adds local names after the vault set; a vault name stays the vault label", () => {
    const known = parseNote(note("labels: [중요, draft]", "")).metadata.known;
    expect(noteLabelSet(known, ["중요", "긴급"])).toEqual(["중요", "긴급", "draft"]);
    expect(noteLabelSet({}, ["중요"])).toEqual(["중요"]);
  });

  it("finds, resolves and stamps local labels in their note only", () => {
    const text = note("labels: [draft]", "[draft] and [other]\n- [ ] task [draft]\n");
    const set = noteLabelSet(parseNote(text).metadata.known, []);
    expect(findLabels(parseNote(text).source.body, set).map((l) => l.name)).toEqual([
      "draft",
      "draft",
    ]);
    expect(resolveNoteLabel(text, [], 0)).toBe(
      note("labels: [draft]", "~~[draft]~~ and [other]\n- [ ] task [draft]\n"),
    );
    const checked = toggleNoteCheckbox(text, 0, "2026-12-07T10:00:00+09:00");
    expect(checked).toContain("- [x] task [draft]");
    // Without the key the same text has no labels.
    expect(resolveNoteLabel("[draft]\n", [], 0)).toBe("[draft]\n");
    // A line date goes on the line of a local label like on any line.
    const dated = setNoteLineDate(text, 1, "due", "2026-12-10");
    expect(dated).toContain("- [ ] task [draft] 📅 2026-12-10");
    // The note already has the local label open, so adding it again does nothing.
    expect(addNoteLabel(text, "draft", [])).toBeNull();
  });

  it("writes the list in flow style, as given, and removes it when empty", () => {
    expect(formatMetadataValue("labels", ["draft", "a,b", "확인", "yes"])).toBe(
      '[draft, "a,b", 확인, "yes"]',
    );
    expect(formatMetadataValue("labels", [])).toBeNull();
    const base = note("id: 01JFE5K0C4M7N2P8Q3R6S9T1VW\ntopics: [a]\npostapad: 1", "x\n");
    const set = setMetadataValue(base, "labels", ["draft"]);
    expect(set).toBe(
      note("id: 01JFE5K0C4M7N2P8Q3R6S9T1VW\ntopics: [a]\nlabels: [draft]\npostapad: 1", "x\n"),
    );
    expect(setMetadataValue(set, "labels", [])).toBe(base);
  });

  it("adds and removes entries by NFC name, keeping the others as written", () => {
    expect(withLocalLabel(undefined, "a")).toEqual(["a"]);
    expect(withLocalLabel([" pad", "a"], "a")).toEqual([" pad", "a"]);
    expect(withLocalLabel(["a"], "확인".normalize("NFD"))).toEqual(["a", "확인"]);
    expect(withoutLocalLabel([" pad", "확인".normalize("NFD"), "b"], "확인")).toEqual([
      " pad",
      "b",
    ]);
  });
});
