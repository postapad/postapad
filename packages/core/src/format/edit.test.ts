import { describe, expect, it } from "vitest";
import { BOM } from "./constants";
import {
  MetadataEditError,
  adoptNote,
  createNoteText,
  removeMetadataKey,
  setMetadataValue,
  updateMetadata,
} from "./edit";
import { parseNote, serializeNote } from "./parse";
import type { Ulid } from "./types";

const ID = "01JFD3Q8ZK7W2N5V9XGMRT4B6C" as Ulid;
const ID2 = "01JFE000000000000000000000" as Ulid;
const T1 = "2026-12-05T13:20:00+09:00";
const T2 = "2026-12-06T08:00:00+09:00";

const lf = (...lines: string[]) => lines.map((l) => l + "\n").join("");
const crlf = (...lines: string[]) => lines.map((l) => l + "\r\n").join("");

function reason(fn: () => unknown): string | undefined {
  try {
    fn();
  } catch (e) {
    if (e instanceof MetadataEditError) return e.reason;
    throw e;
  }
  return undefined;
}

const BASIC = lf(
  "---",
  `id: ${ID}`,
  `created: ${T1}`,
  `updated: ${T1}`,
  "title: Weekend plan",
  "pinned: true",
  "postapad: 1",
  "---",
  "# Weekend plan",
);

describe("updateMetadata: existing frontmatter (§3.4)", () => {
  it("replaces only the changed key's line", () => {
    const out = setMetadataValue(BASIC, "title", "주말 계획");
    expect(out).toBe(BASIC.replace("title: Weekend plan", "title: 주말 계획"));
  });

  it("removes only the key's line", () => {
    expect(removeMetadataKey(BASIC, "pinned")).toBe(BASIC.replace("pinned: true\n", ""));
    expect(setMetadataValue(BASIC, "pinned", false)).toBe(BASIC.replace("pinned: true\n", ""));
  });

  it("inserts a new key after the closest preceding canonical key", () => {
    expect(setMetadataValue(BASIC, "overview", true)).toBe(
      BASIC.replace("pinned: true\n", "pinned: true\noverview: true\n"),
    );
    expect(setMetadataValue(setMetadataValue(BASIC, "overview", true), "overview", false)).toBe(
      BASIC,
    );
    expect(setMetadataValue(BASIC, "archived", true)).toBe(
      BASIC.replace("pinned: true\n", "pinned: true\narchived: true\n"),
    );
    expect(setMetadataValue(BASIC, "topics", ["home", "weekend: maybe"])).toBe(
      BASIC.replace(
        "title: Weekend plan\n",
        'title: Weekend plan\ntopics: [home, "weekend: maybe"]\n',
      ),
    );
  });

  it("inserts as the first YAML line when no preceding key is present", () => {
    const text = lf("---", "# hand comment", "postapad: 1", "---", "body");
    expect(setMetadataValue(text, "title", "T")).toBe(
      lf("---", "title: T", "# hand comment", "postapad: 1", "---", "body"),
    );
  });

  it("inserts into an empty block and before a closing line at end of file", () => {
    expect(setMetadataValue(lf("---", "---", "body"), "pinned", true)).toBe(
      lf("---", "pinned: true", "---", "body"),
    );
    expect(setMetadataValue(`---\nid: ${ID}\n---`, "pinned", true)).toBe(
      `---\nid: ${ID}\npinned: true\n---`,
    );
  });

  it("keeps a trailing comment, key spelling and other lines byte-exact", () => {
    const text = lf(
      "---",
      "# comment",
      "title: Reading list",
      `updated: ${T1}   # edited on phone`,
      "topics:",
      "  - reading",
      "  - 책",
      "summary: |",
      "  kept",
      "",
      "postapad: 1",
      "---",
      "Body.",
    );
    const out = updateMetadata(text, { updated: T2, topics: ["a", "b"] });
    expect(out).toBe(
      lf(
        "---",
        "# comment",
        "title: Reading list",
        `updated: ${T2}   # edited on phone`,
        "topics: [a, b]",
        "summary: |",
        "  kept",
        "",
        "postapad: 1",
        "---",
        "Body.",
      ),
    );
  });

  it("replaces only the value text of a single-line value", () => {
    const text = lf(
      "---",
      "title:\t'it''s # not'  # c",
      "source : x",
      "color:",
      "code: a 'b # c",
      "---",
    );
    const out = updateMetadata(text, { title: "new", source: "z", color: "red", code: "go" });
    expect(out).toBe(
      lf("---", "title:\tnew  # c", "source : z", "color: red", "code: go # c", "---"),
    );
  });

  it("refuses an insert that would move the trailing lines of a |+ value", () => {
    const text = lf("---", "title: |+", "  foo", "", "", "color: red", "---");
    expect(parseNote(text).metadata.known.title).toBe("foo\n\n\n");
    expect(reason(() => setMetadataValue(text, "topics", ["a"]))).toBe("unsafe-edit");
    // Removing a key after an unknown |+ value would join blank lines to that value.
    const unknown = lf("---", "notes: |+", "  keep", "", "title: x", "", "---");
    expect(reason(() => removeMetadataKey(unknown, "title"))).toBe("unsafe-edit");
    // Changing the |+ key itself or a later key is fine.
    expect(setMetadataValue(text, "color", "teal")).toBe(
      lf("---", "title: |+", "  foo", "", "", "color: teal", "---"),
    );
  });

  it("refuses an edit that would move blank lines owned by a nested |+ value", () => {
    for (const nested of [
      ["notes:", "  a: |+", "    keep", ""],
      ["notes:", "  - |+", "    keep", ""],
      ["notes:", "  - k: >+", "      keep", ""],
    ]) {
      // Removing the key after the value would join the blank lines below it to the value.
      const text = lf("---", ...nested, "title: x", "", "---");
      expect(reason(() => removeMetadataKey(text, "title"))).toBe("unsafe-edit");
      expect(setMetadataValue(text, "title", "new")).toBe(
        lf("---", ...nested, "title: new", "", "---"),
      );
    }
    // Other chomping styles do not own the blank lines.
    for (const header of ["|", "|-", ">", ">-"]) {
      const text = lf("---", "notes:", `  a: ${header}`, "    keep", "", "title: x", "---");
      expect(removeMetadataKey(text, "title")).toBe(
        lf("---", "notes:", `  a: ${header}`, "    keep", "", "---"),
      );
    }
  });

  it("round-trips nested block scalars byte-exact", () => {
    const text = lf(
      "---",
      "notes:",
      "  keep: |+",
      "    one",
      "",
      "  strip: |-",
      "    two",
      "  fold: >",
      "    three",
      "",
      "  last: |+",
      "    four",
      "",
      "",
      "title: x",
      "---",
      "body",
    );
    const parsed = parseNote(text);
    expect(parsed.metadata.state).toBe("valid");
    expect(serializeNote(parsed.source)).toBe(text);
    const crlfText = text.split("\n").join("\r\n");
    expect(serializeNote(parseNote(crlfText).source)).toBe(crlfText);
    expect(setMetadataValue(text, "title", "new")).toBe(text.replace("title: x", "title: new"));
  });

  it("keeps a quoted key as written", () => {
    expect(setMetadataValue(lf("---", '"title": old', "---"), "title", "new")).toBe(
      lf("---", '"title": new', "---"),
    );
  });

  it("removes a multi-line value including indented comments but not trailing ones", () => {
    const text = lf("---", "topics:", "  # inner", "  - a", "", "# after", "postapad: 1", "---");
    expect(removeMetadataKey(text, "topics")).toBe(lf("---", "", "# after", "postapad: 1", "---"));
  });

  it("never absorbs or deletes neighbouring comment lines", () => {
    const text = lf("---", "  # leading indented comment", "-weird: key", "---");
    const added = setMetadataValue(text, "title", "x");
    expect(added).toBe(lf("---", "title: x", "  # leading indented comment", "-weird: key", "---"));
    expect(removeMetadataKey(added, "title")).toBe(text);
  });

  it("removes defaults and empty values (§3.3)", () => {
    const text = lf("---", "topics: [a]", "color: red", "shape: circle", "code: py", "---");
    const out = updateMetadata(text, { topics: [], color: "yellow", shape: "square", code: false });
    expect(out).toBe(lf("---", "---"));
  });

  it("quotes strings per §3.4", () => {
    const out = updateMetadata(lf("---", "---"), {
      title: "yes",
      source: "2026-12-05",
      code: "true",
      topics: ["a,b", "중요", "null"],
    });
    expect(out).toBe(
      lf(
        "---",
        'title: "yes"',
        'topics: ["a,b", 중요, "null"]',
        'code: "true"',
        'source: "2026-12-05"',
        "---",
      ),
    );
  });

  it("uses the file's first line ending for inserted lines (CRLF)", () => {
    const text = crlf(
      "---",
      `id: ${ID}`,
      "title: Windows memo",
      "postapad: 1",
      "---",
      "# 제목",
      "",
      "body",
    );
    const out = updateMetadata(text, { pinned: true, title: "윈도 메모" });
    expect(out).toBe(
      crlf(
        "---",
        `id: ${ID}`,
        "title: 윈도 메모",
        "pinned: true",
        "postapad: 1",
        "---",
        "# 제목",
        "",
        "body",
      ),
    );
  });

  it("uses LF when the first line ending is LF even if the body has CRLF", () => {
    const text = "---\npostapad: 1\n---\r\nline\r\n";
    expect(setMetadataValue(text, "pinned", true)).toBe(
      "---\npinned: true\npostapad: 1\n---\r\nline\r\n",
    );
  });

  it("keeps a BOM", () => {
    const text = BOM + lf("---", "postapad: 1", "---", "x");
    expect(setMetadataValue(text, "title", "한글")).toBe(
      BOM + lf("---", "title: 한글", "postapad: 1", "---", "x"),
    );
  });

  it("returns the same text for an empty patch", () => {
    expect(updateMetadata(BASIC, {})).toBe(BASIC);
  });
});

describe("updateMetadata: refusals", () => {
  it("never writes read-only files (§7)", () => {
    const text = lf("---", `id: ${ID}`, "postapad: 2", "---");
    expect(reason(() => setMetadataValue(text, "pinned", true))).toBe("unsupported-version");
    const bad = lf("---", `id: ${ID}`, 'postapad: "1"', "---");
    expect(reason(() => setMetadataValue(bad, "pinned", true))).toBe("unsupported-version");
  });

  it("never adds keys to invalid frontmatter (§3.2)", () => {
    const text = lf("---", "Meeting notes", "---", "Discussed the budget.");
    expect(reason(() => setMetadataValue(text, "pinned", true))).toBe("invalid-frontmatter");
    expect(reason(() => adoptNote(text, { id: ID, created: T1, updated: T1 }))).toBe(
      "invalid-frontmatter",
    );
  });

  it("changes nothing in a note with an invalid id unless confirmed (§4)", () => {
    const text = lf("---", "id: not-a-ulid", "title: x", "---");
    expect(reason(() => setMetadataValue(text, "title", "new"))).toBe("invalid-id");
    expect(reason(() => adoptNote(text, { id: ID, created: T1, updated: T1 }))).toBe("invalid-id");
    expect(setMetadataValue(text, "id", ID, { allowIdChange: true })).toBe(
      lf("---", `id: ${ID}`, "title: x", "---"),
    );
  });

  it("never changes or removes a valid id unless confirmed", () => {
    expect(reason(() => setMetadataValue(BASIC, "id", ID2))).toBe("id-change");
    expect(reason(() => removeMetadataKey(BASIC, "id"))).toBe("id-change");
    expect(setMetadataValue(BASIC, "id", ID.toLowerCase() as Ulid)).toBe(
      BASIC.replace(ID, ID.toLowerCase()),
    );
    expect(setMetadataValue(BASIC, "id", ID2, { allowIdChange: true })).toBe(
      BASIC.replace(ID, ID2),
    );
  });

  it("rejects wrong-typed values", () => {
    expect(reason(() => setMetadataValue(BASIC, "created", "2026-12-05"))).toBe("invalid-value");
    expect(
      reason(() => setMetadataValue(BASIC, "id", "nope" as Ulid, { allowIdChange: true })),
    ).toBe("invalid-value");
    expect(reason(() => setMetadataValue(BASIC, "postapad", 0))).toBe("invalid-value");
    expect(reason(() => setMetadataValue(BASIC, "code", ""))).toBe("invalid-value");
    expect(reason(() => updateMetadata(BASIC, { pinned: "yes" as unknown as boolean }))).toBe(
      "invalid-value",
    );
  });
});

describe("adoptNote (§4)", () => {
  const info = { id: ID, created: T1, updated: T2 };
  const block = (eol: string) =>
    ["---", `id: ${ID}`, `created: ${T1}`, `updated: ${T2}`, "postapad: 1", "---"]
      .map((l) => l + eol)
      .join("");

  it("adds a block to a file without frontmatter", () => {
    expect(adoptNote("# Grocery\n", info)).toBe(block("\n") + "# Grocery\n");
    expect(adoptNote("", info)).toBe(block("\n"));
    expect(adoptNote("no newline", info)).toBe(block("\n") + "no newline");
  });

  it("puts the block after a BOM and uses the file's line ending", () => {
    expect(adoptNote(BOM + "한글 메모\r\n", info)).toBe(BOM + block("\r\n") + "한글 메모\r\n");
    expect(adoptNote("a\rb", info)).toBe(block("\r") + "a\rb");
  });

  it("keeps a leading thematic break without a closing line as body", () => {
    const text = lf("---", "", "A note.");
    expect(adoptNote(text, info)).toBe(block("\n") + text);
    expect(parseNote(adoptNote(text, info)).source.body).toBe(text);
  });

  it("adds only missing keys to existing frontmatter", () => {
    // Out-of-canonical-order file: postapad goes after title, its closest preceding
    // canonical key that is present (§3.4), not after updated.
    const text = lf("---", "title: Old", `created: ${T2}`, "custom: 1", "---", "body");
    expect(adoptNote(text, info)).toBe(
      lf(
        "---",
        `id: ${ID}`,
        "title: Old",
        "postapad: 1",
        `created: ${T2}`,
        `updated: ${T2}`,
        "custom: 1",
        "---",
        "body",
      ),
    );
  });

  it("does nothing for an adopted note", () => {
    expect(adoptNote(BASIC, { id: ID2, created: T2, updated: T2 })).toBe(BASIC);
  });
});

describe("createNoteText (§3.4)", () => {
  it("writes canonical order, LF, body directly after the block", () => {
    const text = createNoteText(
      {
        postapad: 1,
        title: "Shopping ideas",
        topics: ["home", "weekend"],
        color: "yellow",
        shape: "rounded",
        pinned: false,
        updated: T2,
        created: T1,
        id: ID,
      },
      "# Shopping ideas",
    );
    expect(text).toBe(
      lf(
        "---",
        `id: ${ID}`,
        `created: ${T1}`,
        `updated: ${T2}`,
        "title: Shopping ideas",
        "topics: [home, weekend]",
        "shape: rounded",
        "postapad: 1",
        "---",
      ) + "# Shopping ideas",
    );
  });

  it("writes the body verbatim, adding no final newline (§2.2)", () => {
    const head = lf("---", `id: ${ID}`, `created: ${T1}`, `updated: ${T1}`, "postapad: 1", "---");
    for (const body of ["Draft", "a\r\nb", "a\rb\n", "\n"]) {
      expect(createNoteText({ id: ID, created: T1, updated: T1 }, body)).toBe(head + body);
    }
  });

  it("gives a minimal note the required keys and keeps an empty body empty", () => {
    expect(createNoteText({ id: ID, created: T1, updated: T1 })).toBe(
      lf("---", `id: ${ID}`, `created: ${T1}`, `updated: ${T1}`, "postapad: 1", "---"),
    );
  });

  it("reads back what it writes", () => {
    const meta = {
      id: ID,
      created: T1,
      updated: T2,
      title: "제목: 부제",
      topics: ["생활", "a, b"],
      color: "teal",
      shape: "circle",
      code: "python",
      pinned: true,
      archived: true,
      source: "메모.txt",
      postapad: 1,
    };
    const note = parseNote(createNoteText(meta, "body\n"));
    expect(note.metadata.known).toEqual(meta);
    expect(note.metadata.invalidKeys).toEqual([]);
  });
});
