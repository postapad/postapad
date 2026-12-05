import { describe, expect, it } from "vitest";
import {
  hasTopic,
  isArchived,
  isPinned,
  noteCodeMode,
  noteColor,
  noteShape,
  noteTopics,
  withTopic,
  withoutTopic,
} from "./accessors";
import { updateMetadata } from "./edit";
import { parseNote } from "./parse";

const note = (yaml: string) =>
  parseNote(`---\nid: 01JFD3Q8ZK7W2N5V9XGMRT4B6C\n${yaml}---\nbody\n`).metadata.known;

describe("metadata accessors", () => {
  it("defaults apply when keys are missing", () => {
    const m = note("");
    expect(noteColor(m)).toBe("yellow");
    expect(noteShape(m)).toBe("square");
    expect(noteCodeMode(m)).toBe(false);
    expect(isPinned(m)).toBe(false);
    expect(isArchived(m)).toBe(false);
    expect(noteTopics(m)).toEqual([]);
  });

  it("unknown color and shape names show as the default; known names are kept", () => {
    expect(noteColor(note("color: teal\n"))).toBe("teal");
    expect(noteColor(note("color: Teal\n"))).toBe("yellow");
    expect(noteColor(note("color: chartreuse\n"))).toBe("yellow");
    expect(noteShape(note("shape: circle\n"))).toBe("circle");
    expect(noteShape(note("shape: hexagon\n"))).toBe("square");
  });

  it("wrongly typed values behave as absent", () => {
    const m = note("color: [a]\npinned: yes please\ncode: [x]\ntopics: oops\n");
    expect(noteColor(m)).toBe("yellow");
    expect(isPinned(m)).toBe(false);
    expect(noteCodeMode(m)).toBe(false);
    expect(noteTopics(m)).toEqual([]);
  });

  it("code mode is false, true or a language id", () => {
    expect(noteCodeMode(note("code: true\n"))).toBe(true);
    expect(noteCodeMode(note("code: false\n"))).toBe(false);
    expect(noteCodeMode(note("code: python\n"))).toBe("python");
    expect(noteCodeMode(note('code: ""\n'))).toBe(false);
  });

  it("topics compare by trim, NFC and case folding; the first spelling wins", () => {
    const m = note("topics: [Home, 한글]\n");
    expect(hasTopic(m, " home ")).toBe(true);
    expect(hasTopic(m, "한글".normalize("NFD"))).toBe(true);
    expect(hasTopic(m, "")).toBe(false);
    expect(withTopic(["Home"], "HOME")).toEqual(["Home"]);
    expect(withTopic(["Home"], " work ")).toEqual(["Home", "work"]);
    expect(withoutTopic(["Home", "work"], "home")).toEqual(["work"]);
    expect(withoutTopic(["Home"], "Home")).toEqual([]);
  });

  it("an emptied topic list removes the key through updateMetadata", () => {
    const text = "---\nid: 01JFD3Q8ZK7W2N5V9XGMRT4B6C\ntopics: [a]\n---\nbody\n";
    const out = updateMetadata(text, { topics: withoutTopic(["a"], "A") });
    expect(out).toBe("---\nid: 01JFD3Q8ZK7W2N5V9XGMRT4B6C\n---\nbody\n");
  });
});
