import { describe, expect, it } from "vitest";
import type { Ulid } from "../../format/types";
import { encodeUtf8 } from "../common";
import type { ConvertContext, SourceFile } from "../types";
import { keepImporter } from "./index";

const IDS = [
  "01JFD3Q8ZK7W2N5V9XGMRT4C01",
  "01JFD3Q8ZK7W2N5V9XGMRT4C02",
  "01JFD3Q8ZK7W2N5V9XGMRT4C03",
];

function ctx(): ConvertContext {
  let n = 0;
  return {
    now: Date.parse("2026-12-08T01:00:00Z"),
    offsetMinutes: 540,
    newId: () => {
      const id = IDS[n++];
      if (id === undefined) throw new Error("too many ids");
      return id as Ulid;
    },
  };
}

const file = (path: string, content: string | Uint8Array): SourceFile => ({
  path,
  bytes: typeof content === "string" ? encodeUtf8(content) : content,
});
const json = (path: string, o: unknown): SourceFile => file(path, JSON.stringify(o));
const run = (files: SourceFile[]) => keepImporter.convert(files, ctx());

describe("keep importer", () => {
  it("is implemented", () => {
    expect(keepImporter.implemented).toBe(true);
  });

  it("maps colours, flags and times", () => {
    const r = run([
      json("Takeout/Keep/a.json", {
        color: "BROWN",
        isPinned: true,
        isTrashed: true,
        textContent: "hi\n",
        createdTimestampUsec: 1795131000000000,
      }),
    ]);
    const n = r.notes[0];
    expect(n?.trashed).toBe(true);
    expect(n?.text).toContain("color: orange\n");
    expect(n?.text).toContain("pinned: true\n");
    expect(n?.text).toContain("keep-color: BROWN\n");
    expect(n?.text).toContain(
      "created: 2026-11-20T08:30:00+09:00\nupdated: 2026-11-20T08:30:00+09:00\n",
    );
    expect(n?.text.endsWith("---\nhi\n")).toBe(true);
  });

  it("keeps the original of an unknown colour and drops default colours", () => {
    const r = run([
      json("Keep/a.json", { color: "MAUVE" }),
      json("Keep/b.json", { color: "DEFAULT" }),
      json("Keep/c.json", { color: "YELLOW" }),
    ]);
    expect(r.notes[0]?.text).toContain("keep-color: MAUVE\n");
    expect(r.notes[1]?.text).not.toContain("color");
    expect(r.notes[2]?.text).not.toContain("color");
  });

  it("writes lists after text, skipping empty rows and joining line breaks", () => {
    const r = run([
      json("Keep/a.json", {
        textContent: "text",
        listContent: [
          { text: "one\ntwo", isChecked: true },
          { text: "", isChecked: false },
          { text: "three", isChecked: false },
        ],
      }),
    ]);
    expect(r.notes[0]?.text.endsWith("---\ntext\n\n- [x] one two\n- [ ] three\n")).toBe(true);
  });

  it("writes web links and reports other annotations and sharees", () => {
    const r = run([
      json("Keep/a.json", {
        annotations: [
          { source: "WEBLINK", title: "", url: "https://example.com/a b" },
          { source: "TOPIC_CATEGORY", category: "FOOD" },
        ],
        sharees: [{ email: "x@example.com" }],
        isFavorite: true,
      }),
    ]);
    expect(r.notes[0]?.text).toContain("keep-isfavorite: true\n");
    expect(r.notes[0]?.text.endsWith("---\n- <https://example.com/a%20b>\n")).toBe(true);
    expect(r.notes[0]?.text).not.toContain("x@example.com");
    expect(r.report.fields.map((f) => f.key)).toEqual(["keep-annotations", "keep-sharees"]);
    expect(r.report.lossy["metadata-in-report"]).toBe(2);
  });

  it("attaches files, counts missing ones and reuses names safely", () => {
    const r = run([
      json("Keep/a.json", {
        attachments: [{ filePath: "p.png" }, { filePath: "gone.png" }, { filePath: "p.png" }],
      }),
      json("Keep/b.json", { attachments: [{ filePath: "p.png" }] }),
      file("Keep/p.png", new Uint8Array([1, 2, 3])),
      file("Keep/unused.png", new Uint8Array([4])),
    ]);
    expect(r.notes[0]?.attachments.map((a) => a.name)).toEqual(["p.png"]);
    expect(r.notes[1]?.attachments).toHaveLength(1);
    expect(r.report.lossy["missing-attachment"]).toBe(1);
    expect(r.report.lossy["attachment-duplicated"]).toBe(1);
    expect(r.report.skipped).toEqual([{ path: "Keep/unused.png", reason: "unsupported-type" }]);
  });

  it("skips bad files without using an id and files outside Keep", () => {
    const r = run([
      file("Keep/bad.json", "{nope"),
      file("Keep/list.json", "[1]"),
      file("Keep/utf.json", new Uint8Array([0xff])),
      json("Other/x.json", { title: "x" }),
      json("Keep/ok.json", { title: "ok" }),
      file("Keep/ok.html", "<p>ok</p>"),
    ]);
    expect(r.notes.map((n) => n.id)).toEqual([IDS[0]]);
    expect(r.report.skipped).toEqual([
      { path: "Keep/bad.json", reason: "invalid-json" },
      { path: "Keep/list.json", reason: "invalid-json" },
      { path: "Keep/ok.html", reason: "html-twin" },
      { path: "Keep/utf.json", reason: "invalid-utf8" },
      { path: "Other/x.json", reason: "unsupported-type" },
    ]);
  });

  it("handles fields of the wrong type without throwing", () => {
    const r = run([
      json("Keep/a.json", {
        title: 5,
        labels: "Home",
        listContent: [1],
        isPinned: "yes",
        createdTimestampUsec: "soon",
        attachments: {},
      }),
    ]);
    expect(r.notes).toHaveLength(1);
    expect(r.report.lossy["invalid-date"]).toBe(1);
    expect(r.notes[0]?.text).toContain('keep-title: "5"');
  });
});
