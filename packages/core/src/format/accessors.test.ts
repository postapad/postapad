import { describe, expect, it } from "vitest";
import {
  hasTopic,
  isArchived,
  isPinned,
  noteAiChatId,
  noteCodeMode,
  noteColor,
  noteShape,
  noteTopics,
  withTopic,
  withoutTopic,
} from "./accessors";
import { createNoteText, updateMetadata } from "./edit";
import { parseNote } from "./parse";
import type { Ulid } from "./types";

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

  it("ai-chat reads as an upper-case ULID; any other value behaves as absent", () => {
    expect(noteAiChatId(note(""))).toBeNull();
    expect(noteAiChatId(note("ai-chat: 01JFE3A4B5C6D7E8F9G0H1J2K4\n"))).toBe(
      "01JFE3A4B5C6D7E8F9G0H1J2K4",
    );
    expect(noteAiChatId(note("ai-chat: 01jfe3a4b5c6d7e8f9g0h1j2k4\n"))).toBe(
      "01JFE3A4B5C6D7E8F9G0H1J2K4",
    );
    // A plain all-digit ULID resolves to a number in YAML; it still reads as the id.
    expect(noteAiChatId(note("ai-chat: 01234567890123456789012345\n"))).toBe(
      "01234567890123456789012345",
    );
    expect(noteAiChatId(note('ai-chat: "01JFE3A4B5C6D7E8F9G0H1J2K4"\n'))).toBe(
      "01JFE3A4B5C6D7E8F9G0H1J2K4",
    );
    expect(noteAiChatId(note("ai-chat: chat-1\n"))).toBeNull();
    expect(noteAiChatId(note("ai-chat: [01JFE3A4B5C6D7E8F9G0H1J2K4]\n"))).toBeNull();
    expect(noteAiChatId(note("ai-chat: 81JFE3A4B5C6D7E8F9G0H1J2K4\n"))).toBeNull();
  });

  it("ai-chat is written plain before postapad, and removed by null", () => {
    const text = createNoteText(
      {
        id: "01JFD3Q8ZK7W2N5V9XGMRT4B6C" as Ulid,
        created: "2026-12-07T10:00:00+01:00",
        updated: "2026-12-07T10:00:00+01:00",
        title: "Trip ideas",
        "ai-chat": "01JFE3A4B5C6D7E8F9G0H1J2K4" as Ulid,
      },
      "Body\n",
    );
    expect(text).toBe(
      "---\nid: 01JFD3Q8ZK7W2N5V9XGMRT4B6C\ncreated: 2026-12-07T10:00:00+01:00\n" +
        "updated: 2026-12-07T10:00:00+01:00\ntitle: Trip ideas\n" +
        "ai-chat: 01JFE3A4B5C6D7E8F9G0H1J2K4\npostapad: 1\n---\nBody\n",
    );
    expect(noteAiChatId(parseNote(text).metadata.known)).toBe("01JFE3A4B5C6D7E8F9G0H1J2K4");
    expect(updateMetadata(text, { "ai-chat": null })).toBe(
      "---\nid: 01JFD3Q8ZK7W2N5V9XGMRT4B6C\ncreated: 2026-12-07T10:00:00+01:00\n" +
        "updated: 2026-12-07T10:00:00+01:00\ntitle: Trip ideas\npostapad: 1\n---\nBody\n",
    );
    expect(() => updateMetadata(text, { "ai-chat": "chat-1" as Ulid })).toThrow(/not a ULID/);
  });
});
