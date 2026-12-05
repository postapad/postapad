import { describe, expect, it } from "vitest";
import {
  addLabel,
  checkLabelName,
  moveLabel,
  recolorLabel,
  removeLabel,
  renameLabel,
  slotLabel,
} from "../src/labels/defs";
import { labelAtCaret, labelInsertEdit, labelToggleEdit } from "../src/labels/edit";
import { computeLivePreview } from "../src/editor/live-preview";
import { isResolveKey, labelSlotForKey } from "../src/editor/keys";
import type { LabelDef } from "@postapad/core";

const defs: LabelDef[] = [
  { name: "중요", color: "red" },
  { name: "긴급", color: "orange" },
];
const names = defs.map((d) => d.name);
const apply = (text: string, e: { from: number; to: number; insert: string }) =>
  text.slice(0, e.from) + e.insert + text.slice(e.to);

describe("label definitions", () => {
  it("validates names (NFC, brackets, duplicates)", () => {
    expect(checkLabelName(defs, "  ")).toBe("empty");
    expect(checkLabelName(defs, "a[b")).toBe("invalid");
    expect(checkLabelName(defs, "중요")).toBe("duplicate");
    expect(checkLabelName(defs, "중요", 0)).toBe("ok");
    expect(checkLabelName(defs, "한")).toBe("ok");
  });
  it("adds, renames, recolors, reorders and removes without mutating", () => {
    const a = addLabel(defs, "확인", "blue");
    expect(a.map((d) => d.name)).toEqual(["중요", "긴급", "확인"]);
    expect(addLabel(a, "확인", "red")).toEqual(a);
    expect(renameLabel(defs, 0, "나중").map((d) => d.name)).toEqual(["나중", "긴급"]);
    expect(renameLabel(defs, 0, "긴급")).toEqual(defs);
    expect(recolorLabel(defs, 1, "green")[1]!.color).toBe("green");
    expect(moveLabel(defs, 1, 0).map((d) => d.name)).toEqual(["긴급", "중요"]);
    expect(removeLabel(defs, 0).map((d) => d.name)).toEqual(["긴급"]);
    expect(defs).toHaveLength(2);
  });
  it("maps hotkey slots 1..9", () => {
    expect(slotLabel(defs, 1)?.name).toBe("중요");
    expect(slotLabel(defs, 3)).toBeNull();
    expect(slotLabel(defs, 10)).toBeNull();
  });
});

describe("label edits", () => {
  it("inserts [name] after the selection without replacing text", () => {
    const e = labelInsertEdit("abc", { from: 1, to: 2 }, "중요");
    expect(apply("abc", e)).toBe("ab[중요]c");
    expect(e.selFrom).toBe(2 + 4);
  });
  it("resolves by wrapping in ~~ and unresolves back, byte exact elsewhere", () => {
    const text = "---\nid: X\n---\n끝 [중요] 그리고 [긴급]\n";
    const at = text.indexOf("[중요]") + 2;
    const e = labelToggleEdit(text, { from: at, to: at }, names)!;
    const resolved = apply(text, e);
    expect(resolved).toBe("---\nid: X\n---\n끝 ~~[중요]~~ 그리고 [긴급]\n");
    const at2 = resolved.indexOf("[중요]") + 1;
    const back = labelToggleEdit(resolved, { from: at2, to: at2 }, names)!;
    expect(apply(resolved, back)).toBe(text);
  });
  it("does nothing away from a label or for an undefined name", () => {
    expect(labelToggleEdit("x [중요] y", { from: 0, to: 0 }, names)).toBeNull();
    expect(labelToggleEdit("[maybe]", { from: 2, to: 2 }, names)).toBeNull();
  });
});

describe("label chips in the live preview", () => {
  const styles = defs;
  it("renders a chip with hidden brackets, struck when resolved", () => {
    const specs = computeLivePreview("a [중요] b ~~[긴급]~~", [], undefined, styles);
    const marks = specs.filter((s) => s.type === "mark" && s.cls.includes("cm-md-label"));
    expect(marks).toHaveLength(2);
    expect(marks.some((m) => m.type === "mark" && m.cls.includes("cm-md-label-red"))).toBe(true);
    expect(marks.some((m) => m.type === "mark" && m.cls.includes("cm-md-label-done"))).toBe(true);
    expect(specs.filter((s) => s.type === "hide" && s.to - s.from === 1)).toHaveLength(4);
  });
  it("shows raw brackets while the selection touches the label", () => {
    const specs = computeLivePreview("a [중요] b", [{ from: 4, to: 4 }], undefined, styles);
    expect(specs.some((s) => s.type === "mark" && s.cls.includes("cm-md-label-raw"))).toBe(true);
    expect(specs.some((s) => s.type === "hide")).toBe(false);
  });
  it("ignores undefined names, code and the frontmatter", () => {
    const text = "---\ntitle: [중요]\n---\n`[중요]` [maybe]\n";
    expect(
      computeLivePreview(text, [], undefined, styles).some(
        (s) => s.type === "mark" && s.cls.includes("cm-md-label"),
      ),
    ).toBe(false);
  });
});

describe("label chord", () => {
  const ev = (o: Partial<KeyboardEvent>) =>
    ({
      key: "!",
      code: "Digit1",
      altKey: false,
      shiftKey: true,
      ctrlKey: true,
      metaKey: false,
      ...o,
    }) as KeyboardEvent;
  it("matches by physical digit, with Shift, even while composing", () => {
    expect(labelSlotForKey(ev({}), false)).toBe(1);
    expect(
      labelSlotForKey(ev({ code: "Digit9", key: "(", isComposing: true, keyCode: 229 }), false),
    ).toBe(9);
    expect(labelSlotForKey(ev({ shiftKey: false }), false)).toBeNull();
    expect(labelSlotForKey(ev({ code: "Digit0" }), false)).toBeNull();
    expect(labelSlotForKey(ev({ altKey: true }), false)).toBeNull();
    expect(labelSlotForKey(ev({ ctrlKey: false, metaKey: true }), false)).toBeNull();
    expect(labelSlotForKey(ev({ ctrlKey: false, metaKey: true }), true)).toBe(1);
  });
});

describe("resolve chord and caret lookup", () => {
  const ev = (o: Partial<KeyboardEvent>) =>
    ({
      key: "Enter",
      code: "Enter",
      altKey: false,
      shiftKey: true,
      ctrlKey: true,
      metaKey: false,
      ...o,
    }) as KeyboardEvent;
  it("is Ctrl/Cmd+Shift+Enter, also while an IME reports Process", () => {
    expect(isResolveKey(ev({}), false)).toBe(true);
    expect(isResolveKey(ev({ key: "Process", isComposing: true, keyCode: 229 }), false)).toBe(true);
    expect(isResolveKey(ev({ shiftKey: false }), false)).toBe(false);
    expect(isResolveKey(ev({ altKey: true }), false)).toBe(false);
    expect(isResolveKey(ev({ ctrlKey: false, metaKey: true }), true)).toBe(true);
  });
  it("finds the label and its extent next to the caret, resolved or not", () => {
    const text = "앞 [긴급] 뒤 ~~[중요]~~";
    expect(labelAtCaret(text, { from: 4, to: 4 }, names)).toEqual({
      from: 2,
      to: 6,
      resolved: false,
    });
    const at = text.indexOf("[중요]") + 2;
    expect(labelAtCaret(text, { from: at, to: at }, names)).toEqual({
      from: text.indexOf("~~"),
      to: text.length,
      resolved: true,
    });
    expect(labelAtCaret(text, { from: 7, to: 7 }, names)).toBeNull();
  });
});
