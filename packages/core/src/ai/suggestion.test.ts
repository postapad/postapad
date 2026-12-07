import { describe, expect, it } from "vitest";
import {
  acceptInBody,
  acceptInNote,
  checkTextEdit,
  labelEdits,
  linkEdits,
  noteBody,
  rebaseTextEdit,
  suggestionFromDraft,
  textEditDraft,
  textHash,
  withBody,
} from "./suggestion";
import { applyTextEdits } from "./queue";

const NOTE = "﻿---\r\nid: 01H\r\ntitle: 한글\r\n---\r\n첫 줄 hello world\r\nsecond line\r\n";
const BODY = "첫 줄 hello world\r\nsecond line\r\n";

describe("textHash", () => {
  it("is stable and differs for small changes", () => {
    expect(textHash("abc")).toBe(textHash("abc"));
    expect(textHash("abc")).not.toBe(textHash("abd"));
    expect(textHash("")).not.toBe(textHash(" "));
    expect(textHash("한글")).not.toBe(textHash("한굴"));
  });
});

describe("text-edit drafts", () => {
  it("records the body base and the expected text of every range", () => {
    expect(noteBody(NOTE)).toBe(BODY);
    const at = BODY.indexOf("hello");
    const d = textEditDraft(NOTE, "01H", [{ from: at, to: at + 5, insert: "안녕" }]);
    expect(d.kind).toBe("text-edit");
    if (d.kind !== "text-edit") return;
    expect(d.base).toBe(textHash(BODY));
    expect(d.edits[0]!.expected).toBe("hello");
    const s = suggestionFromDraft(d, "job-3");
    expect(s.id).toBe("sugg-job-3");
    expect(s.jobId).toBe("job-3");
  });

  it("applies to the unchanged body and keeps BOM, frontmatter and CRLF byte for byte", () => {
    const at = BODY.indexOf("hello");
    const d = textEditDraft(NOTE, "01H", [{ from: at, to: at + 5, insert: "안녕" }]);
    if (d.kind !== "text-edit") throw new Error("kind");
    expect(checkTextEdit(BODY, d)).toEqual({ ok: true });
    const r = acceptInNote(NOTE, d);
    expect(r).toEqual({ ok: true, text: NOTE.replace("hello", "안녕") });
  });

  it("refuses as stale when the body changed anywhere, even outside the ranges", () => {
    const at = BODY.indexOf("hello");
    const d = textEditDraft(NOTE, "01H", [{ from: at, to: at + 5, insert: "x" }]);
    if (d.kind !== "text-edit") throw new Error("kind");
    const changed = BODY.replace("second", "Second");
    expect(checkTextEdit(changed, d)).toMatchObject({ ok: false, reason: "stale" });
    expect(acceptInBody(changed, d)).toMatchObject({ ok: false, reason: "stale" });
    expect(acceptInNote(NOTE.replace("second", "Second"), d)).toMatchObject({ reason: "stale" });
  });

  it("is not stale when only the frontmatter changed (an updated stamp)", () => {
    const d = textEditDraft(NOTE, "01H", [{ from: 0, to: 0, insert: "# " }]);
    if (d.kind !== "text-edit") throw new Error("kind");
    const restamped = NOTE.replace("title: 한글", "title: 한글\r\nupdated: 2026-12-07");
    const r = acceptInNote(restamped, d);
    expect(r.ok && r.text.endsWith("# " + BODY)).toBe(true);
  });

  it("an undo back to the base text makes the suggestion valid again", () => {
    const d = textEditDraft(NOTE, "01H", [{ from: 0, to: 0, insert: "> " }]);
    if (d.kind !== "text-edit") throw new Error("kind");
    expect(checkTextEdit(BODY + "x", d).ok).toBe(false);
    expect(checkTextEdit(BODY, d).ok).toBe(true);
  });

  it("reports overlapping and out-of-range edits", () => {
    const base = textHash("abcdef");
    const overlap = [
      { from: 0, to: 3, expected: "abc", insert: "" },
      { from: 2, to: 4, expected: "cd", insert: "" },
    ];
    expect(checkTextEdit("abcdef", { base, edits: overlap })).toMatchObject({ reason: "overlap" });
    const range = [{ from: 4, to: 9, expected: "ef", insert: "" }];
    expect(checkTextEdit("abcdef", { base, edits: range })).toMatchObject({ reason: "range" });
  });
});

describe("withBody", () => {
  it("adds a line break after a closing delimiter written without one", () => {
    expect(withBody("---\r\nid: a\r\n---", "")).toBe("---\r\nid: a\r\n---");
    expect(withBody("---\r\nid: a\r\n---", "x")).toBe("---\r\nid: a\r\n---\r\nx");
    expect(withBody("plain", "new")).toBe("new");
    expect(withBody("﻿plain", "new")).toBe("﻿new");
  });
});

describe("card edits", () => {
  it("labels: appends missing labels on a new last line and resolves removed ones", () => {
    const body = "todo [work] and [[note]] and ~~[old]~~ [old]\n";
    const edits = labelEdits(body, ["work", "home", "home"], ["old"]);
    const r = applyTextEdits(body, edits);
    expect(r).toEqual({
      ok: true,
      text: "todo [work] and [[note]] and ~~[old]~~ ~~[old]~~\n[home]\n",
    });
    expect(labelEdits("a\r\nb", ["x"], [])).toEqual([
      { from: 4, to: 4, expected: "", insert: "\r\n[x]" },
    ]);
    expect(labelEdits("", ["x"], ["nope"])).toEqual([
      { from: 0, to: 0, expected: "", insert: "[x]" },
    ]);
  });

  it("links: links the anchor in place, else appends a link line", () => {
    const body = "See the plan here.\n";
    const id1 = "01H" + "Z".repeat(22) + "1";
    const id2 = "01H" + "Z".repeat(22) + "2";
    const edits = linkEdits(
      body,
      [
        { toNoteId: id1, anchor: "the plan" },
        { toNoteId: id2, anchor: "missing words" },
        { toNoteId: "not-a-ulid", anchor: "here" },
      ],
      (id) => (id === id2 ? "Other" : null),
    );
    const r = applyTextEdits(body, edits);
    expect(r.ok).toBe(true);
    if (!r.ok) return;
    expect(r.text.startsWith(`See [[${id1}|the plan]] here.\n`)).toBe(true);
    expect(r.text.endsWith(`[[${id2}|Other]]\n`)).toBe(true);
  });

  it("links: skips anchors inside links, code and fences; a retry changes nothing", () => {
    const id1 = "01H" + "Z".repeat(22) + "1";
    const id2 = "01H" + "Z".repeat(22) + "2";
    const body = `see [[${id2}|the plan]] and \`the plan\`
\`\`\`
the plan
\`\`\`
`;
    const edits = linkEdits(body, [{ toNoteId: id1, anchor: "the plan" }], () => "Plan");
    const r = applyTextEdits(body, edits);
    expect(r.ok).toBe(true);
    if (!r.ok) return;
    expect(r.text).toBe(
      body +
        `[[${id1}|Plan]]
`.replace(/^/, ""),
    );
    expect(linkEdits(r.text, [{ toNoteId: id1, anchor: "the plan" }], () => "Plan")).toEqual([]);
  });
});

describe("rebaseTextEdit", () => {
  const s = { base: "b0", edits: [{ from: 10, to: 14, insert: "X", expected: "abcd" }] };
  it("shifts ranges by what changed before them, keeps those after", () => {
    expect(rebaseTextEdit(s, [{ from: 0, to: 2, insert: "hello" }], "b1")).toEqual({
      base: "b1",
      edits: [{ from: 13, to: 17, insert: "X", expected: "abcd" }],
    });
    expect(rebaseTextEdit(s, [{ from: 14, to: 20, insert: "" }], "b1")?.edits[0]).toMatchObject({
      from: 10,
      to: 14,
    });
    expect(rebaseTextEdit(s, [{ from: 10, to: 10, insert: "++" }], "b1")?.edits[0]).toMatchObject({
      from: 12,
      to: 16,
    });
  });
  it("refuses an overlap", () => {
    expect(rebaseTextEdit(s, [{ from: 12, to: 20, insert: "" }], "b1")).toBeNull();
  });
});
