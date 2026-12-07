import { describe, expect, it } from "vitest";
import {
  buildChatRequest,
  capThinking,
  CHAT_LIMITS,
  chatTitleFrom,
  chatTranscript,
  chatUserContent,
  citationsToLinks,
  findQuote,
  insertionText,
  normalizeChat,
  normalizeChatMessage,
  buildSummaryRequest,
  CHAT_SUMMARY_PROMPT,
  parseSummary,
  summaryInput,
  type AiChatMessage,
} from "./chat";

const ID = "01HZZZZZZZZZZZZZZZZZZZZZZA";
const CHAT = "01HZZZZZZZZZZZZZZZZZZZZZZC";

const msg = (
  seq: number,
  role: "user" | "assistant",
  text: string,
  o: Partial<AiChatMessage> = {},
): AiChatMessage => ({
  v: 1,
  chatId: CHAT,
  seq,
  role,
  text,
  state: "done",
  ...o,
});

describe("normalizing records", () => {
  it("accepts a chat, fills defaults and keeps unknown fields", () => {
    const c = normalizeChat({ v: 1, id: CHAT, title: "T", future: { a: 1 }, lastSeq: 3 });
    expect(c).toMatchObject({
      id: CHAT,
      title: "T",
      explore: false,
      trashedAt: null,
      lastSeq: 3,
      savedNotes: [],
    });
    expect((c as unknown as Record<string, unknown>).future).toEqual({ a: 1 });
  });
  it("rejects what is not a chat or message", () => {
    expect(normalizeChat(null)).toBeNull();
    expect(normalizeChat({ v: 2, id: "x" })).toBeNull();
    expect(normalizeChat({ v: 1 })).toBeNull();
    expect(normalizeChatMessage({ v: 1, chatId: CHAT, seq: 0, role: "user", text: "" })).toBeNull();
    expect(normalizeChatMessage({ v: 1, chatId: CHAT, seq: 1, role: "bot", text: "" })).toBeNull();
    expect(normalizeChatMessage({ v: 1, chatId: CHAT, seq: 1, role: "user" })).toBeNull();
  });
  it("normalizes partial messages", () => {
    const m = normalizeChatMessage({
      v: 1,
      chatId: CHAT,
      seq: 2,
      role: "assistant",
      text: "hi",
      state: "weird",
      notices: [{ kind: "history-cut", droppedMessages: 2 }, { kind: "nope" }],
      citations: [{ noteId: ID, status: "verified", from: 1, to: 5 }, 3],
      extra: 1,
    });
    expect(m).toMatchObject({
      state: "done",
      notices: [{ kind: "history-cut", droppedMessages: 2 }],
    });
    expect(m!.citations).toEqual([
      { noteId: ID, quote: null, from: 1, to: 5, status: "verified", title: null },
    ]);
    expect((m as unknown as Record<string, unknown>).extra).toBe(1);
    expect(
      normalizeChatMessage({ v: 1, chatId: CHAT, seq: 1, role: "user", text: "a", state: "error" })!
        .state,
    ).toBe("done");
  });
});

describe("chat title and thinking cap", () => {
  it("uses the first non-empty line", () => {
    expect(chatTitleFrom("\n\n  Hello   there \nsecond")).toBe("Hello there");
    expect(chatTitleFrom("   ")).toBe("");
    expect(chatTitleFrom("안녕하세요 반갑습니다")).toBe("안녕하세요 반갑습니다");
  });
  it("cuts on a code point", () => {
    const t = chatTitleFrom("😀".repeat(80));
    expect(Array.from(t)).toHaveLength(CHAT_LIMITS.titleChars + 1);
    expect(t.endsWith("…")).toBe(true);
    expect(t.includes("�")).toBe(false);
  });
  it("caps thinking without splitting a surrogate pair", () => {
    const long = "a" + "😀".repeat(CHAT_LIMITS.maxThinkingChars);
    const c = capThinking(long);
    expect(c.endsWith("…")).toBe(true);
    expect(/[\ud800-\udbff]…$/.test(c)).toBe(false);
    expect(capThinking("short")).toBe("short");
  });
});

describe("buildChatRequest", () => {
  const room = { tokens: null, chars: 1000 };
  it("frames attachments and keeps them with their message in later turns", () => {
    const att = [{ kind: "note" as const, noteId: ID, title: 'A "q"', text: "body" }];
    expect(chatUserContent("hi", att)).toBe(`hi\n\n<note id="${ID}" title="A  q ">\nbody\n</note>`);
    const r = buildChatRequest({
      model: "m",
      prior: [msg(1, "user", "q1", { attachments: att }), msg(2, "assistant", "a1")],
      text: "q2",
      room,
      params: {},
    });
    expect(r.ok && r.request.messages.map((m) => m.role)).toEqual(["user", "assistant", "user"]);
    expect(r.ok && r.request.messages[0]!.content).toContain("<note");
    expect(r.ok && r.request.messages[2]!.content).toBe("q2");
    expect(r.ok && r.request.maxTokens).toBeNull();
  });
  it("drops whole oldest pairs and reports the count, never the newest message", () => {
    const prior = [
      msg(1, "user", "a".repeat(300)),
      msg(2, "assistant", "b".repeat(300)),
      msg(3, "user", "c".repeat(300)),
      msg(4, "assistant", "d".repeat(300)),
    ];
    const r = buildChatRequest({ model: "m", prior, text: "n".repeat(100), room, params: {} });
    expect(r.ok).toBe(true);
    if (!r.ok) return;
    expect(r.droppedMessages).toBe(2);
    expect(r.request.messages.map((m) => m.content[0])).toEqual(["c", "d", "n"]);
  });
  it("does not skip a group to keep an older one", () => {
    const prior = [
      msg(1, "user", "a"),
      msg(2, "assistant", "b"),
      msg(3, "user", "c".repeat(900)),
      msg(4, "assistant", "d"),
    ];
    const r = buildChatRequest({ model: "m", prior, text: "n".repeat(100), room, params: {} });
    expect(r.ok && r.droppedMessages).toBe(4);
  });
  it("refuses a new message that alone exceeds the room", () => {
    const r = buildChatRequest({ model: "m", prior: [], text: "x".repeat(1001), room, params: {} });
    expect(r).toMatchObject({ ok: false, reason: "too-long", room: 1000 });
  });
  it("sends assistant text only and skips errors, empty and streaming answers", () => {
    const prior = [
      msg(1, "user", "q1"),
      msg(2, "assistant", "partial", { state: "error", thinking: "t" }),
      msg(3, "user", "q2"),
      msg(4, "assistant", "kept", { state: "stopped", thinking: "t" }),
      msg(5, "user", "q3"),
      msg(6, "assistant", "", { state: "streaming" }),
    ];
    const r = buildChatRequest({ model: "m", prior, text: "q4", room, params: {} });
    expect(r.ok && r.request.messages.map((m) => m.content)).toEqual([
      "q1\n\nq2",
      "kept",
      "q3\n\nq4",
    ]);
  });
  it("applies the model's parameters and the history share", () => {
    const prior = [msg(1, "user", "a".repeat(400)), msg(2, "assistant", "b".repeat(400))];
    const r = buildChatRequest({
      model: "m",
      prior,
      text: "n",
      room,
      params: { temperature: 0.2 },
      historyShare: 0.5,
    });
    expect(r.ok && r.request.params?.temperature).toBe(0.2);
    expect(r.ok && r.droppedMessages).toBe(2);
  });
  it("sizes by tokens when the window is known", () => {
    const r = buildChatRequest({
      model: "m",
      prior: [msg(1, "user", "가".repeat(400)), msg(2, "assistant", "나".repeat(400))],
      text: "n",
      room: { tokens: 500, chars: null },
      params: {},
    });
    expect(r.ok && r.droppedMessages).toBe(2);
  });
});

describe("findQuote", () => {
  it("finds quotes across whitespace runs and curly quotes", () => {
    const body = "Hello   “world”\n\nline two";
    const q = findQuote(body, 'world" line');
    expect(q && body.slice(q.from, q.to)).toBe("world”\n\nline");
  });
  it("drops an ellipsis at the ends", () => {
    const body = "alpha beta gamma";
    const q = findQuote(body, "…beta gamma...");
    expect(q && body.slice(q.from, q.to)).toBe("beta gamma");
  });
  it("maps NFC quotes back to NFD Korean offsets", () => {
    const body = "앞 " + "한글".normalize("NFD") + " 뒤";
    const q = findQuote(body, "한글");
    expect(q && body.slice(q.from, q.to)).toBe("한글".normalize("NFD"));
  });
  it("returns null when absent or empty", () => {
    expect(findQuote("abc", "xyz")).toBeNull();
    expect(findQuote("abc", "...")).toBeNull();
  });
});

describe("citations as links and transcript", () => {
  const text = `Fly [cite:${ID} "May 3"] and [cite:${ID} "no"] or [cite:ZZZ].`;
  const citations = [
    {
      noteId: ID,
      quote: "May 3",
      from: 4,
      to: text.indexOf("] and") + 1,
      status: "verified" as const,
      title: "Trip",
    },
    {
      noteId: ID,
      quote: "no",
      from: text.indexOf("[cite:", 10),
      to: text.indexOf(" or"),
      status: "quote-not-found" as const,
      title: "Trip",
    },
    {
      noteId: "ZZZ",
      quote: null,
      from: text.indexOf("[cite:ZZZ"),
      to: text.length - 1,
      status: "not-read" as const,
      title: null,
    },
  ];
  it("writes verified citations as note links and removes the rest", () => {
    expect(citationsToLinks(text, citations)).toBe(
      `Fly [[${ID}|Trip]] "May 3" and (unverified source) or (unverified source).`,
    );
    expect(citationsToLinks("plain", undefined)).toBe("plain");
  });
  it("builds the English transcript in seq order", () => {
    const messages = [
      msg(3, "user", "next"),
      msg(1, "user", "first", {
        attachments: [{ kind: "note", noteId: ID, title: "Trip", text: "x" }],
      }),
      msg(2, "assistant", text, { model: "m1", citations, thinking: "SECRET THOUGHT" }),
      msg(4, "assistant", "oops", { state: "error", model: "m1" }),
      msg(5, "user", "again"),
      msg(6, "assistant", "half", { state: "stopped", model: "m2" }),
    ];
    expect(chatTranscript(messages)).toBe(
      [
        `**You**\n\nfirst\nAttached: [[${ID}|Trip]]`,
        `**AI** · m1\n\nFly [[${ID}|Trip]] "May 3" and (unverified source) or (unverified source).`,
        "**You**\n\nnext",
        "**You**\n\nagain",
        "**AI** · m2\n\nhalf\n\n(stopped)",
      ].join("\n\n"),
    );
    expect(chatTranscript(messages)).not.toContain("SECRET");
  });
  it("fits the summary input from the end with whole messages", () => {
    const messages = [
      msg(1, "user", "a".repeat(100)),
      msg(2, "assistant", "b".repeat(100)),
      msg(3, "user", "c".repeat(30)),
    ];
    const r = summaryInput(messages, { tokens: null, chars: 80 });
    expect(r).toMatchObject({ kept: 1, total: 3 });
    expect(r.text).toBe("**You**\n\n" + "c".repeat(30));
    expect(summaryInput(messages, { tokens: null, chars: 10_000 }).kept).toBe(3);
    expect(r.truncated).toBe(false);
  });
  it("says when the only message was cut inside", () => {
    const r = summaryInput([msg(1, "user", "a".repeat(100))], { tokens: null, chars: 40 });
    expect(r).toMatchObject({ kept: 1, total: 1, truncated: true });
  });
});

describe("parseSummary", () => {
  it("splits title and body", () => {
    expect(parseSummary("# Plan\n\n- a\n- b")).toEqual({ title: "Plan", body: "- a\n- b" });
    expect(parseSummary("no heading\nmore")).toEqual({ title: "", body: "no heading\nmore" });
    expect(parseSummary("```markdown\n# T\nbody\n```")).toEqual({ title: "T", body: "body" });
  });
});

describe("insertionText", () => {
  it("adds blank lines when not at a line boundary", () => {
    expect(insertionText("abc def", 3, "X\n")).toBe("\n\nX\n\n");
    expect(insertionText("abc\ndef", 4, "X")).toBe("X\n\n");
    expect(insertionText("abc\n", 4, "X")).toBe("X");
    expect(insertionText("abc", 3, "X")).toBe("\n\nX");
    expect(insertionText("", 0, "X")).toBe("X");
  });
  it("uses the note's line ending", () => {
    expect(insertionText("a\r\nb", 1, "X\nY")).toBe("\r\n\r\nX\r\nY");
  });
  it("puts the model's own instructions into the summary request when given", () => {
    expect(buildSummaryRequest("m", "t", {}).system).toBe(CHAT_SUMMARY_PROMPT);
    expect(buildSummaryRequest("m", "t", {}, "custom").system).toBe("custom");
  });
});
