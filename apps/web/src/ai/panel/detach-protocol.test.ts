import { describe, expect, it } from "vitest";
import type { AiJob } from "@postapad/core";
import {
  aiPanelWindowUrl,
  applyJobsUpdate,
  emptyJobsCopy,
  isAiJob,
  isAiPanelWindowSearch,
  jobsChange,
  noteIdsOf,
  parseAiPanelMessage,
  type AiJobsUpdate,
} from "./detach-protocol";
import { parseWindowsMessage } from "../../windows/route";

const job = (id: string, seq: number, over: Partial<AiJob> = {}): AiJob => ({
  id,
  seq,
  skillId: "free-prompt",
  providerId: "p1",
  model: "m",
  noteId: null,
  state: "done",
  text: "hi",
  thinking: "",
  sent: { model: "m", system: null, messages: [{ role: "user", content: "Q" }] } as AiJob["sent"],
  error: null,
  suggestion: null,
  decision: null,
  ...over,
});

const update = (u: Partial<AiJobsUpdate> & Pick<AiJobsUpdate, "rev" | "full">): AiJobsUpdate => ({
  order: [],
  changed: [],
  unseen: [],
  titles: {},
  ...u,
});

describe("AI panel window address", () => {
  it("is the app page with ?view=ai", () => {
    const url = aiPanelWindowUrl("https://example.test/app/?x=1#h");
    expect(url).toBe("https://example.test/app/?view=ai");
    expect(isAiPanelWindowSearch(new URL(url).search)).toBe(true);
    expect(isAiPanelWindowSearch("?view=note&note=x")).toBe(false);
    expect(isAiPanelWindowSearch("")).toBe(false);
  });
});

describe("AI panel messages", () => {
  it("accepts the protocol's messages through the windows channel parser", () => {
    for (const msg of [
      { kind: "hello" },
      { kind: "main-gone" },
      { kind: "close" },
      { kind: "focus" },
      { kind: "toast", text: "Done" },
      { kind: "skills", files: [{ id: "my-skill", text: "a skill file" }] },
      { kind: "skills", files: [] },
      { kind: "action", action: { act: "accept", jobId: "job-1" } },
      { kind: "action", action: { act: "seen", jobIds: ["job-1", "job-2"] } },
      { kind: "action", action: { act: "ask" } },
      { kind: "action", action: { act: "continue", jobId: "job-1" } },
      {
        kind: "action",
        action: { act: "open-params", jobId: "job-1", field: "contextLength", model: true },
      },
      {
        kind: "jobs",
        rev: 1,
        full: true,
        order: ["job-1"],
        changed: [job("job-1", 1)],
        unseen: [],
        titles: {},
      },
    ])
      expect(parseWindowsMessage({ type: "ai-panel", msg }), msg.kind).toEqual({
        type: "ai-panel",
        msg,
      });
  });

  it("drops anything malformed", () => {
    for (const msg of [
      null,
      "hello",
      { kind: "nope" },
      { kind: "toast", text: 5 },
      { kind: "skills", files: [{ id: 1, text: "x" }] },
      { kind: "skills", files: "no" },
      { kind: "toast", text: "x".repeat(5000) },
      { kind: "action", action: { act: "accept" } },
      { kind: "action", action: { act: "delete-all" } },
      { kind: "action", action: { act: "seen", jobIds: [1] } },
      { kind: "action", action: { act: "continue" } },
      { kind: "action", action: { act: "open-params", jobId: "j", field: "nope", model: true } },
      { kind: "action", action: { act: "open-params", jobId: "j", field: "contextLength" } },
      { kind: "jobs", rev: 1.5, full: true, order: [], changed: [], unseen: [], titles: {} },
      { kind: "jobs", rev: 1, full: "yes", order: [], changed: [], unseen: [], titles: {} },
      {
        kind: "jobs",
        rev: 1,
        full: true,
        order: [],
        changed: [{ id: "x" }],
        unseen: [],
        titles: {},
      },
      { kind: "jobs", rev: 1, full: true, order: [], changed: [], unseen: [], titles: { a: 1 } },
    ]) {
      expect(parseAiPanelMessage(msg)).toBeNull();
      expect(parseWindowsMessage({ type: "ai-panel", msg })).toBeNull();
    }
  });

  it("checks every job field the panel reads", () => {
    expect(isAiJob(job("a", 1))).toBe(true);
    expect(isAiJob(job("a", 1, { state: "paused" as AiJob["state"] }))).toBe(false);
    expect(isAiJob(job("a", 1, { decision: "maybe" as AiJob["decision"] }))).toBe(false);
    expect(isAiJob(job("a", 1, { error: { kind: "x" } as AiJob["error"] }))).toBe(false);
    expect(
      isAiJob(
        job("a", 1, {
          sent: { messages: [{ role: "user", content: 1 }] } as unknown as AiJob["sent"],
        }),
      ),
    ).toBe(false);
    const edit = {
      id: "s",
      jobId: "a",
      kind: "text-edit",
      noteId: "N",
      base: "h",
      edits: [],
    } as const;
    expect(isAiJob(job("a", 1, { suggestion: edit as unknown as AiJob["suggestion"] }))).toBe(true);
    expect(
      isAiJob(
        job("a", 1, {
          suggestion: { ...edit, kind: "shell" } as unknown as AiJob["suggestion"],
        }),
      ),
    ).toBe(false);
  });
});

describe("the job stream", () => {
  it("sends every job first and then only the jobs that changed", () => {
    const last = new Map<string, AiJob>();
    const a = job("a", 1);
    const b = job("b", 2, { state: "running" });
    expect(jobsChange([a, b], last, true)).toEqual({ order: ["a", "b"], changed: [a, b] });
    const b2 = { ...b, text: "more" };
    expect(jobsChange([a, b2], last, false)).toEqual({ order: ["a", "b"], changed: [b2] });
    expect(jobsChange([b2], last, false)).toEqual({ order: ["b"], changed: [] });
  });

  it("builds the window's copy from a full update and the changes after it", () => {
    const a = job("a", 1);
    const b = job("b", 2, { state: "running", text: "" });
    let copy = applyJobsUpdate(
      emptyJobsCopy(),
      update({ rev: 1, full: true, order: ["a", "b"], changed: [a, b] }),
    );
    if (copy === "resync") throw new Error("unexpected");
    expect(copy.jobs.map((j) => j.id)).toEqual(["a", "b"]);
    const b2 = { ...b, text: "x" };
    copy = applyJobsUpdate(copy, update({ rev: 2, full: false, order: ["a", "b"], changed: [b2] }));
    if (copy === "resync") throw new Error("unexpected");
    expect(copy.jobs[1]!.text).toBe("x");
    // A removed job leaves the copy.
    copy = applyJobsUpdate(copy, update({ rev: 3, full: false, order: ["b"], changed: [] }));
    if (copy === "resync") throw new Error("unexpected");
    expect(copy.jobs.map((j) => j.id)).toEqual(["b"]);
    expect([...copy.byId.keys()]).toEqual(["b"]);
  });

  it("asks for the whole list again after a missed update, and takes any full update", () => {
    const a = job("a", 1);
    const first = applyJobsUpdate(
      emptyJobsCopy(),
      update({ rev: 1, full: true, order: ["a"], changed: [a] }),
    );
    if (first === "resync") throw new Error("unexpected");
    expect(applyJobsUpdate(first, update({ rev: 3, full: false, order: ["a"] }))).toBe("resync");
    expect(applyJobsUpdate(emptyJobsCopy(), update({ rev: 2, full: false }))).toBe("resync");
    expect(applyJobsUpdate(first, update({ rev: 2, full: false, order: ["a", "z"] }))).toBe(
      "resync",
    );
    // A reloaded main window starts again at 1 with a full list.
    const again = applyJobsUpdate(first, update({ rev: 1, full: true, order: [], changed: [] }));
    expect(again !== "resync" && again.jobs).toEqual([]);
  });

  it("names the notes a suggestion mentions", () => {
    const links = {
      id: "s",
      jobId: "a",
      kind: "links",
      links: [{ fromNoteId: "A", toNoteId: "B", anchor: "x", reason: "r" }],
    };
    expect(noteIdsOf(job("a", 1, { suggestion: links as unknown as AiJob["suggestion"] }))).toEqual(
      ["A", "B"],
    );
    expect(noteIdsOf(job("a", 1))).toEqual([]);
  });
});

describe("chat messages of the panel window", () => {
  it("parses a chat action and rejects a bad one", () => {
    const m = {
      kind: "action",
      action: { act: "chat", id: 3, call: { call: "stop", chatId: "C" } },
    };
    expect(parseAiPanelMessage(m)).toEqual(m);
    expect(
      parseAiPanelMessage({
        kind: "action",
        action: { act: "chat", id: "3", call: { call: "stop", chatId: "C" } },
      }),
    ).toBeNull();
    expect(
      parseAiPanelMessage({
        kind: "action",
        action: { act: "chat", id: 3, call: { call: "send", chatId: "C" } },
      }),
    ).toBeNull();
  });
  it("parses a chats snapshot and a reply, and rejects bad ones", () => {
    const state = {
      ready: true,
      list: [],
      trashed: [],
      open: null,
      targets: [],
      exploreOn: false,
      webOn: false,
      canInsert: false,
      summary: null,
      totalChars: 0,
      large: false,
    };
    expect(parseAiPanelMessage({ kind: "chats", rev: 2, full: false, state })).toEqual({
      kind: "chats",
      rev: 2,
      full: false,
      state,
    });
    expect(
      parseAiPanelMessage({ kind: "chats", rev: 2, full: false, state: { ...state, list: 5 } }),
    ).toBeNull();
    expect(
      parseAiPanelMessage({ kind: "chat-reply", id: 1, reply: { kind: "insert", result: "ok" } }),
    ).not.toBeNull();
    expect(
      parseAiPanelMessage({ kind: "chat-reply", id: 1, reply: { kind: "insert", result: "x" } }),
    ).toBeNull();
  });
});
