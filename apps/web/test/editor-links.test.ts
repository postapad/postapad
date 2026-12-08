// Note links in the editor: the pure edits that write them, the chips that draw them (decorations only: the text is
// never changed), the `[[` autocomplete state (opens on typing, frozen while an IME composes), candidate ranking and
// the link chord (Alt+K, Cmd+Shift+K on a Mac).
import { describe, expect, it } from "vitest";
import { EditorState } from "@codemirror/state";
import { ensureSyntaxTree } from "@codemirror/language";
import type { LinkState } from "@postapad/core";
import { markdownLanguage, refreshEffect, type PreviewCtx } from "../src/editor/cm-extensions";
import { documentFor, docText } from "../src/editor/doc-text";
import { computeLivePreview } from "../src/editor/live-preview";
import { computeFullPreview } from "../src/editor/full/full-model";
import { noteLinkComplete, findTrigger } from "../src/editor/links/autocomplete";
import { rankCandidates, type CandidateEntry } from "../src/editor/links/candidates";
import {
  dropLinkEdit,
  insertLinkEdit,
  inTableRow,
  quoteNoteBody,
} from "../src/editor/links/link-edit";
import { textOffset } from "../src/editor/links/link-chips";
import { isLinkChord, linkShortcut } from "../src/editor/keys";

const ID = "01JFD3Q8ZK7W2N5V9XGMRT4B6C";
const choice = { id: ID, label: "Shopping ideas", title: "Shopping ideas" };
const apply = (text: string, e: { from: number; to: number; insert: string }) =>
  text.slice(0, e.from) + e.insert + text.slice(e.to);
const key = (over: Partial<Parameters<typeof isLinkChord>[0]>) => ({
  key: "K",
  code: "KeyK",
  altKey: false,
  shiftKey: true,
  ctrlKey: true,
  metaKey: false,
  ...over,
});

describe("insertLinkEdit", () => {
  it("writes an id link with the title at the caret", () => {
    const e = insertLinkEdit("see ", { from: 4, to: 4 }, choice);
    expect(apply("see ", e)).toBe(`see [[${ID}|Shopping ideas]]`);
    expect(e.selFrom).toBe(e.insert.length + 4);
  });
  it("uses the selected words as the link text", () => {
    const e = insertLinkEdit("buy the lamp now", { from: 4, to: 12 }, choice);
    expect(apply("buy the lamp now", e)).toBe(`buy [[${ID}|the lamp]] now`);
  });
  it("uses the title for a selection over several lines", () => {
    const e = insertLinkEdit("a\nb", { from: 0, to: 3 }, choice);
    expect(e.insert).toBe(`[[${ID}|Shopping ideas]]`);
  });
  it("replaces the typed [[query and writes a bare id link for an untitled note", () => {
    const text = "x [[sho";
    const e = insertLinkEdit(
      text,
      { from: 7, to: 7 },
      { ...choice, title: null },
      { from: 2, to: 7 },
    );
    expect(apply(text, e)).toBe(`x [[${ID}]]`);
  });
  it("escapes the separator inside a table row and the title's brackets", () => {
    const text = "| a | b |";
    expect(inTableRow(text, 3)).toBe(true);
    const e = insertLinkEdit(text, { from: 2, to: 2 }, { ...choice, title: "a|b [x]" });
    expect(e.insert).toBe(`[[${ID}\\|a\\|b \\[x\\]]]`);
    expect(inTableRow("one\n| a |", 1)).toBe(false);
  });
});

describe("quoteNoteBody", () => {
  it("writes the quote, a blank line and nothing else", () => {
    expect(quoteNoteBody(ID, "Plan", "one\n\ntwo")).toBe(`> [[${ID}|Plan]]\n> one\n>\n> two\n\n`);
    expect(quoteNoteBody(ID, null, "x")).toBe(`> [[${ID}]]\n> x\n\n`);
  });
});

describe("rankCandidates", () => {
  const e = (id: string, title: string, modified: number, extra: Partial<CandidateEntry> = {}) => ({
    id,
    title,
    untitled: false,
    titleKey: title.toLowerCase(),
    modified,
    trashedAt: null,
    ...extra,
  });
  const entries = [
    e("A", "Reading list", 1),
    e("B", "List of ideas", 2),
    e("C", "Garden", 3),
    e("D", "Old list", 9, { trashedAt: 5 }),
    e("E", "", 4, { untitled: true }),
  ];
  it("lists every live note for a blank query, newest first", () => {
    expect(rankCandidates(entries, "", 10, "Untitled").map((c) => c.id)).toEqual([
      "E",
      "C",
      "B",
      "A",
    ]);
  });
  it("puts titles that start with the query first and skips the trash and the open note", () => {
    expect(rankCandidates(entries, "list", 10, "Untitled").map((c) => c.id)).toEqual(["B", "A"]);
    expect(rankCandidates(entries, "list", 10, "Untitled", "B").map((c) => c.id)).toEqual(["A"]);
    expect(rankCandidates(entries, "", 2, "Untitled")).toHaveLength(2);
  });
  it("names an untitled note with the placeholder and links it without text", () => {
    expect(rankCandidates(entries, "", 10, "Untitled")[0]).toEqual({
      id: "E",
      label: "Untitled",
      title: null,
    });
  });
});

describe("link chips", () => {
  const text = `see [[${ID}|the plan]] and [[Other]]\n`;
  const resolve = (): LinkState => "ok";
  const hidden = (t: string, specs: ReturnType<typeof computeLivePreview>) =>
    specs.flatMap((s) =>
      s.type === "hide" && /^(?:\[\[|\]\])/.test(t.slice(s.from, s.to))
        ? [t.slice(s.from, s.to)]
        : [],
    );
  it("hides the id part and the closing brackets, keeps the text", () => {
    const specs = computeLivePreview(text, [], undefined, [], resolve);
    expect(hidden(text, specs)).toEqual([`[[${ID}|`, "]]"]);
    const chip = specs.find((s) => s.type === "mark" && s.cls.includes("cm-md-notelink-ok")) as
      { from: number; to: number } | undefined;
    expect(chip && text.slice(chip.from, chip.to)).toBe("the plan");
  });
  it("shows the markers of a link the selection touches (still marked)", () => {
    const at = text.indexOf("plan");
    const specs = computeLivePreview(text, [{ from: at, to: at }], undefined, [], resolve);
    expect(hidden(text, specs)).toEqual([]);
    expect(specs.some((s) => s.type === "mark" && s.cls.includes("cm-md-notelink-raw"))).toBe(true);
  });
  it("never hides a link without text, and marks its state", () => {
    const specs = computeLivePreview("[[Other]]", [], undefined, [], () => "missing");
    expect(specs.filter((s) => s.type === "hide")).toEqual([]);
    expect(specs.some((s) => s.type === "mark" && s.cls.includes("cm-md-notelink-missing"))).toBe(
      true,
    );
  });
  it("draws chips in full mode whatever the selection, and nothing without a resolver", () => {
    const full = computeFullPreview(text, undefined, [], resolve);
    expect(hidden(text, full as ReturnType<typeof computeLivePreview>)).toContain(`[[${ID}|`);
    expect(computeLivePreview(text, []).some((s) => s.type === "hide")).toBe(false);
  });
  it("leaves the frontmatter and code alone", () => {
    const t = `---\npostapad: 1\n---\n\`[[${ID}|x]]\` [[${ID}|y]]\n`;
    const specs = computeLivePreview(t, [], undefined, [], resolve);
    expect(hidden(t, specs)).toEqual([`[[${ID}|`, "]]"]);
    expect(specs.some((s) => s.type === "hide" && t.startsWith(`[[${ID}|x`, s.from))).toBe(false);
  });
  it("finds the text of a link in a table row after the escaped separator", () => {
    expect(textOffset(`[[${ID}\\|a|b]]`, true)).toBe(2 + 26 + 2);
    expect(textOffset(`[[${ID}|a]]`, false)).toBe(2 + 26 + 1);
    expect(textOffset(`[[${ID}]]`, false)).toBe(-1);
    expect(textOffset(`[[a\\|b]]`, false)).toBe(-1);
  });
});

describe("[[ autocomplete state", () => {
  const items = [choice, { id: "01JFD3Q8ZK7W2N5V9XGMRT4B6D", label: "Garden", title: "Garden" }];
  function setup(text: string, ctx: PreviewCtx = { composing: false }, caret = text.length) {
    const { doc, extension } = documentFor(text);
    const complete = noteLinkComplete(ctx, {
      candidates: (q) => items.filter((c) => c.label.toLowerCase().includes(q.toLowerCase())),
      emptyText: () => "none",
      listLabel: () => "notes",
    });
    const state = EditorState.create({
      doc,
      selection: { anchor: caret },
      extensions: [extension, markdownLanguage, complete.extension],
    });
    ensureSyntaxTree(state, state.doc.length, 1000);
    return { state, complete };
  }
  const type = (state: EditorState, s: string, userEvent = "input.type") =>
    state.update({
      changes: { from: state.selection.main.head, insert: s },
      selection: { anchor: state.selection.main.head + s.length },
      userEvent,
    }).state;

  it("finds the query after [[ and ignores code, escapes and closed links", () => {
    expect(findTrigger(setup("see [[gar").state)).toEqual({
      from: 4,
      query: "gar",
      embed: false,
    });
    expect(findTrigger(setup("see ![[gar").state)).toEqual({
      from: 4,
      query: "gar",
      embed: true,
    });
    expect(findTrigger(setup("see \\[[gar").state)).toBeNull();
    expect(findTrigger(setup("see [[gar]]x").state)).toBeNull();
    expect(findTrigger(setup("`[[gar` x", undefined, 6).state)).toBeNull();
    expect(findTrigger(setup("```\n[[gar").state)).toBeNull();
    expect(findTrigger(setup("[[a|b").state)).toBeNull();
  });
  it("opens when the second [ is typed, follows the query, and closes when the link ends", () => {
    const first = setup("see [");
    const { complete } = first;
    let state = first.state;
    expect(complete.isOpen(state)).toBe(false);
    state = type(state, "[");
    expect(complete.isOpen(state)).toBe(true);
    state = type(state, "gar");
    expect(complete.isOpen(state)).toBe(true);
    state = type(state, "zzz");
    expect(complete.isOpen(state)).toBe(false); // no match: nothing to pick
    state = type(state, "]");
    expect(complete.isOpen(state)).toBe(false);
  });
  it("does not open by moving the caret into an unfinished [[ or by pasting text", () => {
    const { state, complete } = setup("see [[gar");
    expect(complete.isOpen(state)).toBe(false);
    const pasted = setup("see [").state;
    expect(complete.isOpen(type(pasted, "[", "input.paste"))).toBe(false);
  });
  it("does not open or change while an IME composition is active, then follows the committed text", () => {
    const ctx: PreviewCtx = { composing: false };
    const first = setup("see [", ctx);
    const { complete } = first;
    let state = first.state;
    state = type(state, "[");
    expect(complete.isOpen(state)).toBe(true);
    ctx.composing = true;
    state = type(state, "ㄱ", "input.type.compose");
    expect(complete.isOpen(state)).toBe(true); // frozen as it was
    state = type(state, "ㅏ", "input.type.compose");
    ctx.composing = false;
    state = state.update({ effects: refreshEffect.of(null) }).state;
    expect(complete.isOpen(state)).toBe(false); // "ㄱㅏ" matches no title
    // Opening mid-composition never happens.
    const ctx2: PreviewCtx = { composing: true };
    const s2 = setup("see [", ctx2);
    expect(s2.complete.isOpen(type(s2.state, "[", "input.type.compose"))).toBe(false);
    expect(docText(state)).toBe("see [[ㄱㅏ");
  });
});

describe("link chord", () => {
  it("is Alt+K on Windows/Linux and Cmd+Shift+K on a Mac, by physical key, composing or not", () => {
    expect(linkShortcut(false)).toBe("Alt+K");
    expect(linkShortcut(true)).toBe("Mod+Shift+K");
    const altK = { key: "k", shiftKey: false, ctrlKey: false, altKey: true };
    expect(isLinkChord(key(altK), false)).toBe(true);
    expect(
      isLinkChord(key({ ...altK, key: "Process", isComposing: true, keyCode: 229 }), false),
    ).toBe(true);
    expect(isLinkChord(key(altK), false, true)).toBe(true); // Firefox too
    expect(isLinkChord(key(altK), true)).toBe(false); // Option+K types a character on a Mac
    expect(isLinkChord(key({ ctrlKey: false, metaKey: true }), true)).toBe(true);
    expect(isLinkChord(key({ ctrlKey: false, metaKey: true }), false)).toBe(false);
    expect(isLinkChord(key({ ctrlKey: false, metaKey: true, altKey: true }), true)).toBe(false); // Firefox console
    expect(isLinkChord(key({ ...altK, ctrlKey: true }), false)).toBe(false); // AltGr
    expect(isLinkChord(key({ ...altK, code: "KeyJ" }), false)).toBe(false);
  });
  it("keeps Ctrl+Shift+K where the browser leaves it to the page (not Firefox, which opens its console)", () => {
    expect(isLinkChord(key({}), false)).toBe(true);
    expect(isLinkChord(key({ key: "Process", isComposing: true, keyCode: 229 }), false)).toBe(true);
    expect(isLinkChord(key({}), false, true)).toBe(false);
    expect(isLinkChord(key({ shiftKey: false }), false)).toBe(false); // Ctrl+K is the palette
    expect(isLinkChord(key({ altKey: true }), false)).toBe(false);
    expect(isLinkChord(key({ code: "KeyJ" }), false)).toBe(false);
  });
});

describe("dropLinkEdit", () => {
  const choice = { id: "01ARZ3NDEKTSV4RRFFQ69G5FAV", label: "Alpha", title: "Alpha" };
  it("writes the link at the drop point", () => {
    const e = dropLinkEdit("one two", 3, choice);
    expect([e.from, e.to, e.insert]).toEqual([3, 3, "[[01ARZ3NDEKTSV4RRFFQ69G5FAV|Alpha]]"]);
  });
  it("never lands inside the frontmatter block", () => {
    const text = "---\nid: 01ARZ3NDEKTSV4RRFFQ69G5FAV\n---\nbody";
    const e = dropLinkEdit(text, 5, choice);
    expect(e.from).toBeGreaterThanOrEqual(text.indexOf("body") - 1);
  });
  it("uses the id alone for an untitled note", () => {
    expect(dropLinkEdit("x", 1, { ...choice, title: null }).insert).toBe(
      "[[01ARZ3NDEKTSV4RRFFQ69G5FAV]]",
    );
  });
});
