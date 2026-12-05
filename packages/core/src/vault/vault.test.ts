import { describe, expect, it } from "vitest";
import { JsonSyntaxError, parseJsonWithSpans } from "./json";
import {
  LabelsFileWriteError,
  createLabelsFile,
  labelNameProblem,
  parseLabelsFile,
  resolveLabels,
  writeLabelsFile,
  type LabelsFileEntry,
} from "./labels-file";

describe("parseJsonWithSpans", () => {
  it("accepts RFC 8259 values and agrees with JSON.parse", () => {
    const samples = [
      '{"a": [1, -0.5, 2e10, 1E-3, true, false, null], "b": {"c": "\\u00e9\\n\\"\\\\\\/"}}',
      "  []  ",
      '"한글 👩‍💻"',
      "0",
      '{"\\ud83d\\ude00": 1}',
    ];
    for (const s of samples) {
      const root = parseJsonWithSpans(s);
      expect(root.start).toBe(s.length - s.trimStart().length);
      expect(JSON.stringify(toValue(root))).toBe(JSON.stringify(JSON.parse(s)));
    }
  });

  it("rejects what JSON.parse rejects", () => {
    for (const s of [
      "",
      "{",
      "[1,]",
      '{"a":1,}',
      "01",
      "1.",
      ".5",
      "+1",
      "-",
      "NaN",
      "'x'",
      '"a\tb"',
      '"\\x"',
      '"\\u12"',
      "{a: 1}",
      "[1] [2]",
      " []",
      "tru",
    ]) {
      expect(() => {
        JSON.parse(s);
      }, s).toThrow();
      expect(() => parseJsonWithSpans(s), s).toThrow(JsonSyntaxError);
    }
  });

  it("rejects duplicate member names at any depth", () => {
    expect(() => parseJsonWithSpans('{"a": {"x": 1, "x": 2}}')).toThrow(/duplicate member name/);
    expect(() => parseJsonWithSpans('{"a": 1, "\\u0061": 2}')).toThrow(/duplicate/);
  });

  it("skips a leading BOM and keeps offsets in the original text", () => {
    const s = '﻿{"a": "b"}';
    const root = parseJsonWithSpans(s);
    expect(root.start).toBe(1);
    expect(
      root.type === "object" && s.slice(root.members[0]!.value.start, root.members[0]!.value.end),
    ).toBe('"b"');
  });

  it("limits nesting depth instead of overflowing the stack", () => {
    expect(() => parseJsonWithSpans("[".repeat(10000) + "]".repeat(10000))).toThrow(/too deep/);
  });
});

function toValue(n: ReturnType<typeof parseJsonWithSpans>): unknown {
  switch (n.type) {
    case "object":
      return Object.fromEntries(n.members.map((m) => [m.key, toValue(m.value)]));
    case "array":
      return n.items.map(toValue);
    case "null":
      return null;
    default:
      return n.value;
  }
}

describe("label names", () => {
  it("rejects empty, bracketed, multi-line and padded names", () => {
    expect(labelNameProblem("중요")).toBe(null);
    expect(labelNameProblem("two words")).toBe(null);
    expect(labelNameProblem("")).toBe("empty");
    expect(labelNameProblem(" 　")).toBe("empty");
    expect(labelNameProblem("a]")).toBe("invalid");
    expect(labelNameProblem("a\nb")).toBe("invalid");
    expect(labelNameProblem(" x")).toBe("invalid");
    expect(labelNameProblem("x\uD800")).toBe("invalid");
    expect(labelNameProblem("﻿x")).toBe(null); // U+FEFF is not whitespace (FORMAT Terms)
  });
});

describe("resolveLabels", () => {
  const e = (name: string, slot: number | null = null, usable = true): LabelsFileEntry => ({
    name,
    color: null,
    slot,
    usable,
  });

  it("gives explicit slots first, then fills free slots in order", () => {
    const r = resolveLabels([e("a"), e("b", 1), e("c", 1), e("d", 2), e("x", null, false), e("f")]);
    expect(r.map((l) => [l.name, l.slot, l.index])).toEqual(
      [
        ["a", 3],
        ["b", 1],
        ["c", 4],
        ["d", 2],
        ["f", 5],
      ].map(([n, s], i) => [n, s, [0, 1, 2, 3, 5][i]]),
    );
  });

  it("leaves labels beyond nine slots without a slot", () => {
    const r = resolveLabels(Array.from({ length: 11 }, (_, i) => e(`l${i}`)));
    expect(r.map((l) => l.slot)).toEqual([1, 2, 3, 4, 5, 6, 7, 8, 9, null, null]);
  });

  it("normalizes names to NFC and maps unknown colors to gray", () => {
    const [l] = resolveLabels([
      { name: "확인".normalize("NFD"), color: "mauve", slot: null, usable: true },
    ]);
    expect(l!.name).toBe("확인");
    expect(l!.color).toBe("gray");
  });
});

describe("writeLabelsFile", () => {
  it("removes a first member and inserts with the entry's own separator", () => {
    const prev =
      '{"version": 1, "labels": [\n  {\n    "slot": 2,\n    "name": "a",\n    "color": "red"\n  }\n]}';
    const out = writeLabelsFile(prev, [{ name: "a", color: "red", slot: null, from: 0 }]);
    expect(out).toBe(
      '{"version": 1, "labels": [\n  {\n    "name": "a",\n    "color": "red"\n  }\n]}',
    );
    const back = writeLabelsFile(out, [{ name: "a", color: "red", slot: 4, from: 0 }]);
    expect(back).toBe(
      '{"version": 1, "labels": [\n  {\n    "name": "a",\n    "color": "red",\n    "slot": 4\n  }\n]}',
    );
  });

  it("inserts color right after name when slot exists, in the entry's style", () => {
    const prev = '{"version":1,"labels":[{"name":"a","slot":1}]}';
    expect(writeLabelsFile(prev, [{ name: "a", color: "blue", slot: 1, from: 0 }])).toBe(
      '{"version":1,"labels":[{"name":"a","color":"blue","slot":1}]}',
    );
  });

  it("refuses bad input", () => {
    const prev = createLabelsFile([{ name: "a", color: "red", slot: null }]);
    const bad = (labels: Parameters<typeof writeLabelsFile>[1]) => () =>
      writeLabelsFile(prev, labels);
    expect(bad([{ name: "a", color: null, slot: null, from: 1 }])).toThrow(LabelsFileWriteError);
    expect(
      bad([
        { name: "a", color: null, slot: null, from: 0 },
        { name: "b", color: null, slot: null, from: 0 },
      ]),
    ).toThrow(LabelsFileWriteError);
    expect(bad([{ name: "a", color: null, slot: 10 }])).toThrow(LabelsFileWriteError);
    expect(bad([{ name: "a\uDC00", color: null, slot: null }])).toThrow(LabelsFileWriteError);
  });

  it("creates files that parse as written, for many names", () => {
    const names = ["중요", 'a"b', "back\\slash", "tab\there", "emoji 👩‍💻", " sep"];
    const text = createLabelsFile(names.map((name) => ({ name, color: "red", slot: null })));
    expect(JSON.parse(text)).toEqual({
      version: 1,
      labels: names.map((name) => ({ name, color: "red" })),
    });
    const r = parseLabelsFile(text);
    expect(r.status === "valid" && r.entries.map((x) => x.name)).toEqual(names);
  });
});
