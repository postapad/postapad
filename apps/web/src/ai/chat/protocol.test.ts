import { describe, expect, it } from "vitest";
import {
  applyChatsUpdate,
  emptyChatsCopy,
  parseChatCall,
  parseChatReply,
  parseChatState,
  toWireState,
} from "./protocol";
import { emptyChatState, type ChatViewState } from "./types";

const summary = {
  id: "C",
  title: "t",
  providerId: "p",
  model: "m",
  explore: false,
  updated: 1,
  trashedAt: null,
  chars: 3,
  lastSeq: 2,
};
const state = (): ChatViewState => ({
  ...emptyChatState(),
  ready: true,
  list: [summary],
  open: {
    chat: summary,
    messages: [
      { v: 1, chatId: "C", seq: 1, role: "user", text: "hi", state: "done" },
      { v: 1, chatId: "C", seq: 2, role: "assistant", text: "yo", state: "done", sent: "{}" },
    ],
    attachments: [{ noteId: "N", title: "T" }],
    answering: false,
  },
  targets: [{ providerId: "p", name: "P", models: ["m"], exploreOk: true, webMode: null }],
});

describe("chat calls", () => {
  it("accepts every call with the right fields", () => {
    for (const c of [
      { call: "start" },
      { call: "view", chatId: null },
      { call: "view", chatId: "C" },
      { call: "send", chatId: "C", text: "a\nb" },
      { call: "stop", chatId: "C" },
      { call: "retry", chatId: "C", seq: 2 },
      { call: "continue", chatId: "C", seq: 2 },
      { call: "insert", chatId: "C", seq: 2 },
      { call: "sent", chatId: "C", seq: 2 },
      { call: "unattach", chatId: "C", noteId: "N" },
      { call: "target", chatId: "C", providerId: "p", model: "m" },
      { call: "explore", chatId: "C", on: true },
      { call: "rename", chatId: "C", title: "x" },
      { call: "cite", noteId: "N", quote: null },
      { call: "models", providerId: "p" },
      { call: "model-settings", providerId: "p", model: null },
      { call: "save", chatId: "C", title: "t", body: "b" },
      { call: "summary-start", chatId: "C" },
      { call: "empty-trash" },
    ])
      expect(parseChatCall(c)).toEqual(c);
  });
  it("rejects bad types, unknown calls and oversize text", () => {
    expect(parseChatCall(null)).toBeNull();
    expect(parseChatCall({ call: "nope" })).toBeNull();
    expect(parseChatCall({ call: "send", chatId: 1, text: "x" })).toBeNull();
    expect(parseChatCall({ call: "send", chatId: "C", text: "x".repeat(400_001) })).toBeNull();
    expect(parseChatCall({ call: "retry", chatId: "C", seq: 1.5 })).toBeNull();
    expect(parseChatCall({ call: "explore", chatId: "C", on: "yes" })).toBeNull();
    expect(parseChatCall({ call: "rename", chatId: "C", title: "x".repeat(5000) })).toBeNull();
  });
});

describe("chat replies", () => {
  it("parses the three kinds and refuses others", () => {
    expect(parseChatReply({ kind: "send", result: { ok: true } })).toEqual({
      kind: "send",
      result: { ok: true },
    });
    expect(
      parseChatReply({
        kind: "send",
        result: { ok: false, reason: "too-long", tokens: 5, room: 3 },
      }),
    ).toMatchObject({ result: { ok: false, reason: "too-long", tokens: 5, room: 3 } });
    expect(parseChatReply({ kind: "send", result: { ok: false, reason: "weird" } })).toBeNull();
    expect(parseChatReply({ kind: "insert", result: "ok" })).not.toBeNull();
    expect(parseChatReply({ kind: "save", noteId: 3 })).toBeNull();
  });
});

describe("chat state", () => {
  it("round-trips through JSON", () => {
    const s = state();
    expect(parseChatState(JSON.parse(JSON.stringify(s)))).toEqual(s);
  });
  it("rejects a state with a wrong field", () => {
    const bad = JSON.parse(JSON.stringify(state())) as { open: { messages: { role: string }[] } };
    bad.open.messages[0]!.role = "robot";
    expect(parseChatState(bad)).toBeNull();
    const bad2 = JSON.parse(JSON.stringify(state())) as { list: { lastSeq: unknown }[] };
    bad2.list[0]!.lastSeq = "2";
    expect(parseChatState(bad2)).toBeNull();
    expect(parseChatState({})).toBeNull();
  });
  it("takes newer snapshots and drops older ones, a full one always", () => {
    let copy = emptyChatsCopy();
    const a = applyChatsUpdate(copy, { rev: 5, full: false, state: state() });
    expect(a?.rev).toBe(5);
    copy = a!;
    expect(applyChatsUpdate(copy, { rev: 4, full: false, state: state() })).toBeNull();
    expect(applyChatsUpdate(copy, { rev: 6, full: false, state: state() })?.rev).toBe(6);
    expect(applyChatsUpdate(copy, { rev: 1, full: true, state: state() })?.rev).toBe(1);
  });
});

describe("panel window snapshot", () => {
  it("carries no attachment text and no request, but says a request exists", () => {
    const st = state();
    st.open!.messages[0] = {
      ...st.open!.messages[0]!,
      attachments: [{ kind: "note", noteId: "N", title: "T", text: "SECRET BODY" }],
    };
    const wire = toWireState(st);
    expect(JSON.stringify(wire)).not.toContain("SECRET BODY");
    expect(wire.open!.messages[1]).toMatchObject({ hasSent: true });
    expect(wire.open!.messages[1]!.sent).toBeUndefined();
    const back = parseChatState(JSON.parse(JSON.stringify(wire)));
    expect(back?.open?.messages[1]?.hasSent).toBe(true);
    expect(back?.open?.messages[0]?.attachments?.[0]).toMatchObject({ noteId: "N", title: "T" });
  });
  it("parses the on-demand request reply", () => {
    expect(parseChatReply({ kind: "sent", text: "x" })).toEqual({ kind: "sent", text: "x" });
    expect(parseChatReply({ kind: "sent", text: 3 })).toBeNull();
  });
});
