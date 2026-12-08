// Live-preview model, key mapping and the CodeMirror style shim's ordering rule.
import { describe, expect, it } from "vitest";
import { computeLivePreview, type InlineSpec } from "../src/editor/live-preview";
import { FORMAT_SHORTCUTS, formatForKey, isPlainEnter } from "../src/editor/keys";
import { mergeModuleOrder } from "../src/editor/cm-styles";
import { isReservedChord, type KeyLike } from "../src/commands/keymap";

const hidden = (text: string, specs: InlineSpec[]) =>
  specs.filter((s) => s.type === "hide").map((s) => text.slice(s.from, s.to));
const ofType = <T extends InlineSpec["type"]>(specs: InlineSpec[], type: T) =>
  specs.filter((s): s is Extract<InlineSpec, { type: T }> => s.type === type);

describe("computeLivePreview", () => {
  it("renders everything when unfocused", () => {
    const text = "# 제목\n**굵게** *기울임* ~~취소~~ `코드`";
    const specs = computeLivePreview(text, []);
    expect(hidden(text, specs)).toEqual(["# ", "**", "**", "*", "*", "~~", "~~", "`", "`"]);
    expect(ofType(specs, "line").map((s) => s.cls)).toContain("cm-md-h1");
  });
  it("shows markers only for the element the selection touches", () => {
    const text = "**a** **b**";
    const specs = computeLivePreview(text, [{ from: 5, to: 5 }]); // touches the end of **a**
    expect(hidden(text, specs)).toEqual(["**", "**"]); // only **b** is rendered
  });
  it("keeps the heading marker while the cursor is on the line", () => {
    const text = "## 회의\nbody";
    expect(hidden(text, computeLivePreview(text, [{ from: 8, to: 8 }]))).toEqual(["## "]);
    expect(hidden(text, computeLivePreview(text, [{ from: 3, to: 3 }]))).toEqual([]);
  });
  it("turns task items into checkboxes and bullets into glyphs", () => {
    const text = "- [x] 완료\n- [ ] 할 일\n- 항목";
    const specs = computeLivePreview(text, []);
    expect(ofType(specs, "task").map((s) => [text.slice(s.from, s.to), s.checked])).toEqual([
      ["- [x] ", true],
      ["- [ ] ", false],
    ]);
    expect(ofType(specs, "bullet").map((s) => text.slice(s.from, s.to))).toEqual(["-"]);
  });
  it("code blocks keep their text: no inline rendering inside, fences hidden when not touched", () => {
    const text = "```js\n**not bold**\n```\nafter";
    const specs = computeLivePreview(text, []);
    expect(hidden(text, specs)).toEqual(["```", "```"]);
    expect(ofType(specs, "mark").map((s) => s.cls)).toEqual(["cm-md-codeinfo"]);
    expect(ofType(specs, "line")).toHaveLength(3);
    // Touching the block shows the fences.
    expect(hidden(text, computeLivePreview(text, [{ from: 8, to: 8 }]))).toEqual([]);
  });
  it("unclosed fence runs to the end and is not rendered inline", () => {
    const text = "```\n*a*\n";
    expect(hidden(text, computeLivePreview(text, []))).toEqual(["```"]);
  });
  it("quotes get a bar and hide their marker", () => {
    const text = "> 인용\n> 둘";
    const specs = computeLivePreview(text, []);
    expect(hidden(text, specs)).toEqual(["> ", "> "]);
    expect(ofType(specs, "line").every((s) => s.cls.startsWith("cm-md-quote"))).toBe(true);
  });
  it("--- in the body is a rule (or a setext underline), never removed from the text", () => {
    const text = "a\n\n---\n\nb\n---";
    const specs = computeLivePreview(text, []);
    expect(ofType(specs, "line").map((s) => s.cls)).toEqual(
      expect.arrayContaining(["cm-md-hr", "cm-md-h2", "cm-md-setext"]),
    );
  });
});

const key = (o: Partial<KeyLike>): KeyLike => ({
  key: "",
  code: "",
  ctrlKey: true,
  metaKey: false,
  altKey: false,
  shiftKey: false,
  ...o,
});

describe("formatForKey", () => {
  it("maps the default chords", () => {
    expect(formatForKey(key({ key: "b", code: "KeyB" }), false)).toBe("bold");
    expect(formatForKey(key({ key: "i", code: "KeyI" }), false)).toBe("italic");
    expect(formatForKey(key({ key: "e", code: "KeyE" }), false)).toBe("code");
    expect(formatForKey(key({ key: "X", code: "KeyX", shiftKey: true }), false)).toBe("strike");
    expect(formatForKey(key({ key: ">", code: "Period", shiftKey: true }), false)).toBe("quote");
    expect(formatForKey(key({ key: "Enter", code: "Enter" }), false)).toBe("check");
  });
  it("uses Cmd on Mac", () => {
    expect(formatForKey(key({ key: "b", code: "KeyB", ctrlKey: false, metaKey: true }), true)).toBe(
      "bold",
    );
    expect(formatForKey(key({ key: "b", code: "KeyB" }), true)).toBeNull();
  });
  it("falls back to the physical key with a Korean layout", () => {
    expect(formatForKey(key({ key: "ㅠ", code: "KeyB" }), false)).toBe("bold");
  });
  it("also matches in the middle of a composition (the command waits for the commit), by physical key", () => {
    expect(formatForKey(key({ key: "b", code: "KeyB", isComposing: true }), false)).toBe("bold");
    expect(formatForKey(key({ key: "Process", code: "KeyB", keyCode: 229 }), false)).toBe("bold");
    expect(formatForKey(key({ key: "Process", code: "Enter", keyCode: 229 }), false)).toBe("check");
  });
  it("never takes a key without Ctrl/Cmd, composing or not", () => {
    const bare = { ctrlKey: false, code: "KeyB" };
    expect(formatForKey(key({ ...bare, key: "b" }), false)).toBeNull();
    expect(
      formatForKey(key({ ...bare, key: "Process", isComposing: true, keyCode: 229 }), false),
    ).toBeNull();
    expect(
      formatForKey(key({ ...bare, key: "Process", isComposing: true, keyCode: 229 }), true),
    ).toBeNull();
  });
  it("leaves Ctrl+Shift+digits to note labels and Ctrl+/ to the shortcut help", () => {
    for (const d of ["7", "8", "9"])
      expect(formatForKey(key({ key: d, code: `Digit${d}`, shiftKey: true }), false)).toBeNull();
    expect(formatForKey(key({ key: "/", code: "Slash" }), false)).toBeNull();
  });
  it("uses no reserved chord (Insert link takes Mod+K from the palette inside the editor)", () => {
    for (const [kind, spec] of Object.entries(FORMAT_SHORTCUTS)) {
      if (kind === "link") {
        expect(spec).toBe("Mod+K");
        continue;
      }
      expect(isReservedChord(spec, false), spec).toBe(false);
      expect(isReservedChord(spec, true), spec).toBe(false);
    }
  });
  it("IME Enter is not a list-continuation Enter", () => {
    const enter = { key: "Enter", code: "Enter", ctrlKey: false };
    expect(isPlainEnter(key(enter))).toBe(true);
    expect(isPlainEnter(key({ ...enter, isComposing: true }))).toBe(false);
    expect(isPlainEnter(key({ ...enter, keyCode: 229 }))).toBe(false);
    expect(isPlainEnter(key({ ...enter, shiftKey: true }))).toBe(false);
  });
});

describe("style module order (CodeMirror CSS shim)", () => {
  it("inserts new modules in order and keeps later ones winning", () => {
    const list: string[] = [];
    expect(mergeModuleOrder(list, ["theme", "base"])).toBe(true);
    expect(list).toEqual(["theme", "base"]);
    expect(mergeModuleOrder(list, ["theme", "base"])).toBe(false);
    expect(mergeModuleOrder(list, ["extra", "theme", "base"])).toBe(true);
    expect(list).toEqual(["extra", "theme", "base"]);
    expect(mergeModuleOrder(list, ["base", "theme"])).toBe(true); // order conflict: move
    expect(list.indexOf("base")).toBeLessThan(list.indexOf("theme"));
  });
});
