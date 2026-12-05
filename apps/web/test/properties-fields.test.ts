import { describe, expect, it } from "vitest";
import { updateMetadata } from "@postapad/core";
import { buildModel, patchFor } from "../src/properties/fields";

const NOTE =
  "---\npostapad: 1\nid: 01JABCDEFGHJKMNPQRSTVWXYZ0\ntitle: Hello\ntopics: [a, b]\ncolor: blue\nwidget: |\n  one\n  two\nowner: me\n---\nBody\n";

describe("properties model", () => {
  it("lists known fields as values and unknown keys as read-only rows", () => {
    const m = buildModel(NOTE);
    expect(m.state).toBe("valid");
    expect(m.values.title).toBe("Hello");
    expect(m.values.topics).toBe("a, b");
    expect(m.values.color).toBe("blue");
    expect(m.values.pinned).toBe(false);
    expect(m.info.map((r) => r.key)).toEqual(["postapad", "id"]);
    expect(m.other.map((r) => r.key)).toEqual(["widget", "owner"]);
    expect(m.other[1]!.value).toBe("me");
    expect(m.other[0]!.value).toContain("two");
  });

  it("shows empty editable fields when there is no frontmatter", () => {
    const m = buildModel("just text");
    expect(m.state).toBe("none");
    expect(m.values.title).toBe("");
    expect(m.other).toEqual([]);
  });

  it("flags an invalid block and keeps its text", () => {
    const m = buildModel("---\n: : [\n---\nx");
    expect(m.state).toBe("invalid");
    expect(m.rawBlock).toContain(": : [");
  });

  it("builds patches and keeps unknown keys byte-exact when applied", () => {
    expect(patchFor("title", "  ")).toEqual({ title: null });
    expect(patchFor("topics", "x, ,y")).toEqual({ topics: ["x", "y"] });
    expect(patchFor("pinned", true)).toEqual({ pinned: true });
    expect(patchFor("code", "true")).toEqual({ code: true });
    expect(patchFor("code", "ts")).toEqual({ code: "ts" });
    const next = updateMetadata(NOTE, patchFor("title", "New"));
    expect(next).toBe(NOTE.replace("title: Hello", "title: New"));
    expect(updateMetadata(NOTE, patchFor("topics", ""))).toContain(
      "widget: |\n  one\n  two\nowner: me\n",
    );
  });
});
