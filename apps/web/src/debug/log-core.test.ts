import { describe, expect, it } from "vitest";
import {
  RingBuffer,
  baseName,
  cleanString,
  describeTarget,
  errorClass,
  fileSummary,
  stackFrames,
  filterEntries,
  keyClass,
  levelEnabled,
  normalizeLevel,
  parseEntry,
  redactData,
  toJsonl,
  type ElementLike,
  type LogEntry,
} from "./log-core";

describe("levels", () => {
  it("records a level when it is at or above the setting's importance", () => {
    expect(levelEnabled("error", "info")).toBe(true);
    expect(levelEnabled("info", "info")).toBe(true);
    expect(levelEnabled("debug", "info")).toBe(false);
    expect(levelEnabled("trace", "trace")).toBe(true);
    expect(levelEnabled("trace", "debug")).toBe(false);
    expect(levelEnabled("warn", "error")).toBe(false);
  });
  it("falls back to info for an unknown stored value", () => {
    expect(normalizeLevel("loud")).toBe("info");
    expect(normalizeLevel(null)).toBe("info");
    expect(normalizeLevel("trace")).toBe("trace");
  });
});

describe("RingBuffer", () => {
  it("drops the oldest entry when full", () => {
    const r = new RingBuffer<number>(3);
    for (let i = 1; i <= 5; i++) r.push(i);
    expect(r.toArray()).toEqual([3, 4, 5]);
    expect(r.size).toBe(3);
  });
  it("keeps order before it is full and clears", () => {
    const r = new RingBuffer<number>(4);
    r.push(1);
    r.push(2);
    expect(r.toArray()).toEqual([1, 2]);
    r.clear();
    expect(r.toArray()).toEqual([]);
    r.push(9);
    expect(r.toArray()).toEqual([9]);
  });
});

describe("redaction", () => {
  it("masks secrets by key, however nested", () => {
    const out = redactData({
      apiKey: "sk-abc",
      nested: { token: "t", Authorization: "Bearer x" },
      ok: 1,
    }) as Record<string, unknown>;
    expect(out.apiKey).toBe("[redacted]");
    expect((out.nested as Record<string, unknown>).token).toBe("[redacted]");
    expect((out.nested as Record<string, unknown>).Authorization).toBe("[redacted]");
    expect(out.ok).toBe(1);
  });
  it("reduces user text to its length", () => {
    const out = redactData({ text: "my secret diary", title: "Hello", content: "abc" }) as Record<
      string,
      string
    >;
    expect(out).toEqual({ text: "[text:15]", title: "[text:5]", content: "[text:3]" });
  });
  it("keeps only the extension and length of a file, never its name", () => {
    expect(fileSummary("C:\\Users\\me\\My secret title.md")).toBe("[file:.md len=18]");
    expect(cleanString("/home/me/notes/a.md")).toBe("[file:.md len=4]");
    expect(cleanString("failed to read C:\\Users\\me\\x\\y.txt now")).toBe(
      "failed to read [file:.txt len=5] now",
    );
    expect(baseName("a/b/c.md")).toBe("c.md");
    expect(JSON.stringify(redactData({ f: "C:\\Users\\me\\My secret title.md" }))).not.toContain(
      "secret",
    );
  });
  it("cuts a URL's query and masks bearer and key-shaped tokens in text", () => {
    expect(cleanString("https://example.com/a?token=abc#x")).toBe("https://example.com/a");
    expect(cleanString("Authorization: Bearer abcdefghijkl123")).toContain("Bearer [redacted]");
    expect(cleanString("key sk-abcdefghijklmnopqrstuvwx")).not.toContain("abcdefghijkl");
  });
  it("limits depth, size and long strings", () => {
    expect(String(redactData("x".repeat(500))).length).toBeLessThan(230);
    const deep = redactData({ a: { b: { c: { d: { e: 1 } } } } });
    expect(JSON.stringify(deep)).toContain("[deep]");
    expect((redactData(Array.from({ length: 50 }, (_, i) => i)) as unknown[]).length).toBe(21);
  });
  it("turns an Error into its class, never its message", () => {
    expect(redactData(new TypeError("my private words"))).toBe("TypeError");
    expect(errorClass(Object.assign(new Error("x"), { kind: "not-found" }))).toBe(
      "Error:not-found",
    );
    expect(
      stackFrames(
        "TypeError: secret text\n    at f (app://p/assets/a.js:10:5)\n    at app://p/assets/b.js?v=1:3:9",
      ),
    ).toEqual(["a.js:10", "b.js:3"]);
  });
});

describe("keyClass", () => {
  it("never reveals a typed character", () => {
    expect(keyClass({ key: "a" })).toBe("char");
    expect(keyClass({ key: "A", shiftKey: true })).toBe("char");
    expect(keyClass({ key: "한" })).toBe("char");
    expect(keyClass({ key: "7" })).toBe("char");
    expect(keyClass({ key: "€", ctrlKey: true, altKey: true })).toBe("char");
    expect(keyClass({ key: "[", ctrlKey: true, altKey: true })).toBe("char"); // AltGr+8 on a German keyboard
    expect(keyClass({ key: "\\", ctrlKey: true, altKey: true })).toBe("char");
    expect(keyClass({ key: "q", ctrlKey: true, altKey: true })).toBe("char"); // AltGr+Q types a letter on some layouts
    expect(keyClass({ key: "5", ctrlKey: true, altKey: true })).toBe("char");
  });
  it("logs named keys and command chords in full", () => {
    expect(keyClass({ key: "Enter" })).toBe("Enter");
    expect(keyClass({ key: "ArrowLeft", shiftKey: true })).toBe("Shift+ArrowLeft");
    expect(keyClass({ key: "b", ctrlKey: true })).toBe("Ctrl+B");
    expect(keyClass({ key: "ArrowUp", ctrlKey: true, altKey: true })).toBe("Ctrl+Alt+ArrowUp");
    expect(keyClass({ key: " " })).toBe("Space");
    expect(keyClass({ key: "[", ctrlKey: true })).toBe("Ctrl+[");
  });
  it("calls composing keys ime", () => {
    expect(keyClass({ key: "ㅎ", isComposing: true })).toBe("ime");
    expect(keyClass({ key: "Process" })).toBe("ime");
  });
});

const el = (
  tag: string,
  attrs: Record<string, string>,
  parent: ElementLike | null = null,
  text = "",
  priv = false,
): ElementLike => ({
  tagName: tag.toUpperCase(),
  parentElement: parent,
  getAttribute: (n) => attrs[n] ?? null,
  closest: () => (priv ? {} : null),
  textContent: text,
});

describe("describeTarget", () => {
  it("names tag, role, testid, an opt-in command label and the ancestors' testids", () => {
    const root = el("div", { "data-testid": "menubar" });
    const menu = el("div", { "data-testid": "menu-help", role: "menu" }, root);
    const item = el(
      "button",
      { "data-testid": "cmd-help.debugLog", role: "menuitem", "data-command": "help.debugLog" },
      menu,
      "Debug log",
    );
    expect(describeTarget(item)).toEqual({
      tag: "button",
      role: "menuitem",
      testid: "cmd-help.debugLog",
      label: "help.debugLog",
      path: ["menu-help", "menubar"],
    });
  });
  it("never reads aria-label or visible text (a link-trail or note title)", () => {
    const trail = el(
      "button",
      { "data-testid": "link-trail-item", "aria-label": "Meeting with Anna" },
      null,
      "Meeting with Anna",
    );
    const d = JSON.stringify(describeTarget(trail));
    expect(d).not.toContain("Anna");
    expect(describeTarget(trail)?.label).toBeUndefined();
    const row = el(
      "button",
      { "data-testid": "note-row", "data-command": "x" },
      null,
      "My private title",
      true,
    );
    expect(describeTarget(row)).toEqual({ tag: "button", testid: "note-row", priv: true });
  });
});

describe("filter and export", () => {
  const e = (level: LogEntry["level"], cat: string, msg: string): LogEntry => ({
    t: 1,
    level,
    cat,
    msg,
  });
  const all = [e("error", "a", "boom"), e("info", "b", "hello"), e("trace", "c", "move")];
  it("filters by level, category and text", () => {
    expect(filterEntries(all, { level: "info" }).map((x) => x.msg)).toEqual(["boom", "hello"]);
    expect(filterEntries(all, { level: "trace", hiddenCats: new Set(["a"]) }).length).toBe(2);
    expect(filterEntries(all, { level: "trace", text: "HEL" }).map((x) => x.cat)).toEqual(["b"]);
  });
  it("exports one JSON object per line and parses entries back", () => {
    const text = toJsonl(all);
    const lines = text.trim().split("\n");
    expect(lines.length).toBe(3);
    expect(parseEntry(JSON.parse(lines[0]!))).toEqual(all[0]);
    expect(parseEntry({ t: "x" })).toBeNull();
    expect(toJsonl([])).toBe("");
  });
});
