import { describe, expect, it } from "vitest";
import {
  acceptInBody,
  bodyLabels,
  lineViewToStored,
  noteBody,
  parseBeamer,
  parseFindLinks,
  parseOrganize,
  parseRestyle,
  skillSystem,
  type AiChatResult,
} from "../index";

const A = "01JFD3Q8ZK7W2N5V9XGMRT4B6C";
const B = "01JFD3Q8ZK7W2N5V9XGMRT4B6D";
const res = (text: string, stop: AiChatResult["stop"] = "end"): AiChatResult => ({
  model: "m",
  text,
  thinking: "",
  stop,
  usage: null,
});

describe("skillSystem", () => {
  it("fills the language and appends the fixed format", () => {
    expect(skillSystem("Reply in {language}. {x}", "Korean", "FORMAT")).toBe(
      "Reply in Korean. {x}\n\nFORMAT",
    );
  });
});

describe("parseOrganize", () => {
  const ctx = {
    noteId: A,
    currentLabels: ["todo", "old"],
    groups: ["Work", "Home"],
    currentGroup: "Home",
  };
  it("keeps new labels, resolves present ones, moves to an existing group", () => {
    const d = parseOrganize(
      res('```json\n{"add":["[plan]","todo"],"remove":["OLD","nope"],"group":"Work"}\n```'),
      ctx,
    );
    expect(d).toEqual({
      kind: "labels",
      noteId: A,
      add: ["plan"],
      remove: ["old"],
      move: "Work",
    });
  });
  it("is null when nothing changes", () => {
    expect(parseOrganize(res('{"add":[],"remove":[],"group":"Home"}'), ctx)).toBeNull();
  });
  it("refuses malformed, cut-off, unknown-group and bad-label answers as a whole", () => {
    expect(() => parseOrganize(res("sure, here you go"), ctx)).toThrow();
    expect(() => parseOrganize(res('{"add":["a"]}', "max-tokens"), ctx)).toThrow();
    expect(() => parseOrganize(res('{"group":"Nowhere"}'), ctx)).toThrow();
    expect(() => parseOrganize(res('{"add":["two words"]}'), ctx)).toThrow();
    expect(() => parseOrganize(res('{"add":"x"}'), ctx)).toThrow();
  });
});

describe("parseRestyle", () => {
  const note = `---\r\nid: ${A}\r\n---\r\n# a\r\n* one\r\n* two\r\n`;
  const body = noteBody(note);
  const from = body.indexOf("* one");
  const to = body.indexOf("* two") + 5;
  it("makes one text edit on the range, in the note's own line breaks", () => {
    const d = parseRestyle(res("```markdown\n- one\n- two\n```"), {
      noteText: note,
      noteId: A,
      from,
      to,
    });
    expect(d?.kind).toBe("text-edit");
    if (d?.kind !== "text-edit") return;
    expect(d.edits).toHaveLength(1);
    expect(d.edits[0]!.insert).toBe("- one\r\n- two");
    const r = acceptInBody(body, d);
    expect(r.ok && r.text).toBe("# a\r\n- one\r\n- two\r\n");
  });
  it("is null when unchanged and refuses empty or cut-off answers", () => {
    const ctx = { noteText: note, noteId: A, from, to };
    expect(parseRestyle(res("* one\n* two"), ctx)).toBeNull();
    expect(() => parseRestyle(res("  "), ctx)).toThrow();
    expect(() => parseRestyle(res("- one", "max-tokens"), ctx)).toThrow();
  });
});

describe("parseFindLinks", () => {
  const ctx = {
    noteId: A,
    allowed: new Set([B]),
    linked: new Set<string>(),
    body: "We use graphs here.",
  };
  it("builds link cards, dropping an anchor that is not in the note", () => {
    const d = parseFindLinks(
      res(`{"links":[{"to":"${B.toLowerCase()}","anchor":"graphs","reason":"Same topic"}]}`),
      ctx,
    );
    expect(d).toEqual({
      kind: "links",
      links: [{ fromNoteId: A, toNoteId: B, anchor: "graphs", reason: "Same topic" }],
    });
    const d2 = parseFindLinks(
      res(`{"links":[{"to":"${B}","anchor":"missing","reason":"r"}]}`),
      ctx,
    );
    expect(d2?.kind === "links" && d2.links[0]!.anchor).toBe("");
  });
  it("only keeps notes cited and verified in an explored run", () => {
    const text = `{"links":[{"to":"${B}","anchor":"","reason":"Same [cite:${B} \\"x\\"]"}]}`;
    expect(parseFindLinks({ ...res(text), verifiedNotes: [] }, ctx)).toBeNull();
    const ok = parseFindLinks({ ...res(text), verifiedNotes: [B] }, ctx);
    expect(ok?.kind === "links" && ok.links[0]!.reason).toBe("Same");
  });
  it("refuses an unknown target, skips self and linked, and refuses malformed answers", () => {
    expect(() => parseFindLinks(res('{"links":[{"to":"ZZZ"}]}'), ctx)).toThrow();
    expect(() => parseFindLinks(res("{}"), ctx)).toThrow();
    expect(() => parseFindLinks(res("no json"), ctx)).toThrow();
    expect(
      parseFindLinks(res(`{"links":[{"to":"${A}"}]}`), { ...ctx, allowed: new Set([A]) }),
    ).toBeNull();
    expect(
      parseFindLinks(res(`{"links":[{"to":"${B}"}]}`), { ...ctx, linked: new Set([B]) }),
    ).toBeNull();
  });
});

describe("parseBeamer", () => {
  it("is a new note with the answer as its body", () => {
    expect(parseBeamer(res("```\n# T\n\n## S\n```"), "T (Beamer)")).toEqual({
      kind: "new-note",
      title: "T (Beamer)",
      body: "# T\n\n## S\n",
    });
    expect(() => parseBeamer(res(""), "x")).toThrow();
    expect(() => parseBeamer(res("# T", "max-tokens"), "x")).toThrow();
  });
});

describe("helpers", () => {
  it("lineViewToStored counts a CRLF as one position", () => {
    expect(lineViewToStored("a\r\nb\r\nc", 3)).toBe(4);
    expect(lineViewToStored("a\nb", 2)).toBe(2);
  });
  it("bodyLabels skips resolved labels and links", () => {
    expect(bodyLabels("[a] ~~[b]~~ [[c]] [d](x) [A] [e]")).toEqual(["a", "e"]);
  });
});
