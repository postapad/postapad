import { describe, expect, it } from "vitest";
import { parseAiPanelMessage } from "../panel/detach-protocol";
import {
  applyDreamUpdate,
  emptyDreamCopy,
  emptyDreamView,
  parseDreamCall,
  parseDreamView,
  runDreamCall,
  type DreamActions,
  type DreamView,
} from "./protocol";
import type { DreamRecord } from "./store";

const ID = "01J00000000000000000000000";
const span = { noteId: ID, quote: "Spare socks", from: 3, to: 14 };

const record = (over: Partial<DreamRecord["proposal"]> = {}): DreamRecord => ({
  fingerprint: "link:a",
  state: "open",
  titles: { [ID]: "Packing" },
  run: { at: 1, providerId: "p", model: "m" },
  proposal: {
    fingerprint: "link:a",
    candidateId: "c",
    candidateKind: "related",
    change: { action: "link", from: ID, to: ID, anchor: "socks", at: 4 },
    why: "Both are about packing.",
    evidence: [span],
    addition: false,
    bases: {},
    score: 0.5,
    ...over,
  },
});

const view = (over: Partial<DreamView> = {}): DreamView => ({
  ...emptyDreamView(),
  records: [record()],
  busy: ["link:a"],
  groups: ["work"],
  labels: ["todo"],
  loaded: true,
  ...over,
});

const roundTrip = (v: unknown): unknown => JSON.parse(JSON.stringify(v));

describe("dream panel-window protocol", () => {
  it("takes a valid snapshot and the panel message that carries it", () => {
    const v = view({
      phase: "preview",
      preview: { notes: 2, requests: 1, chars: 90, capped: false, candidates: 1 },
    });
    expect(parseDreamView(roundTrip(v))).toEqual(v);
    expect(parseAiPanelMessage(roundTrip({ kind: "dream", rev: 2, full: false, view: v }))).toEqual(
      {
        kind: "dream",
        rev: 2,
        full: false,
        view: v,
      },
    );
  });

  it("refuses a snapshot whose cards could not be shown safely", () => {
    expect(parseDreamView({ ...view(), phase: "dreaming" })).toBeNull();
    expect(
      parseDreamView({
        ...view(),
        records: [record({ change: { action: "explode" } as never })],
      }),
    ).toBeNull();
    // A web source whose address is not http(s) never becomes a link in the window.
    const add = (url: string) =>
      record({
        addition: true,
        change: {
          action: "add",
          note: ID,
          at: 0,
          text: "New fact.",
          insert: "\nNew fact.",
          sources: [{ kind: "web", url, title: "T", quote: "New fact." }],
        },
      });
    expect(parseDreamView({ ...view(), records: [add("https://example.org/a")] })).not.toBeNull();
    expect(parseDreamView({ ...view(), records: [add("javascript:alert(1)")] })).toBeNull();
    expect(parseDreamView({ ...view(), notices: { "link:a": "boom" } })).toBeNull();
  });

  it("reads only the intents it knows, with their fields", () => {
    expect(parseDreamCall({ call: "start" })).toEqual({ call: "start" });
    expect(parseDreamCall({ call: "accept", fingerprint: "link:a" })).toEqual({
      call: "accept",
      fingerprint: "link:a",
    });
    expect(parseDreamCall({ call: "accept" })).toBeNull();
    expect(parseDreamCall({ call: "open", span })).toEqual({ call: "open", span });
    expect(
      parseDreamCall({
        call: "options",
        options: { scope: { kind: "group", group: "work" }, allowAdditions: true, useWeb: false },
      }),
    ).toEqual({
      call: "options",
      options: { scope: { kind: "group", group: "work" }, allowAdditions: true, useWeb: false },
    });
    expect(
      parseDreamCall({ call: "options", options: { scope: { kind: "everything" } } }),
    ).toBeNull();
    expect(parseDreamCall({ call: "write-note", text: "x" })).toBeNull();
    expect(
      parseAiPanelMessage({ kind: "action", action: { act: "dream", call: { call: "run" } } }),
    ).toEqual({ kind: "action", action: { act: "dream", call: { call: "run" } } });
    expect(
      parseAiPanelMessage({ kind: "action", action: { act: "dream", call: { call: "nope" } } }),
    ).toBeNull();
  });

  it("drops a snapshot older than the copy; a full one always starts over", () => {
    const a = view({ error: "a" });
    const b = view({ error: "b" });
    const c1 = applyDreamUpdate(emptyDreamCopy(), { rev: 1, full: true, view: a })!;
    const c2 = applyDreamUpdate(c1, { rev: 2, full: false, view: b })!;
    expect(c2.view?.error).toBe("b");
    expect(applyDreamUpdate(c2, { rev: 2, full: false, view: a })).toBeNull();
    // The main window reloaded: its count starts again at 1 with a full snapshot.
    expect(applyDreamUpdate(c2, { rev: 1, full: true, view: a })?.view?.error).toBe("a");
  });

  it("maps every intent to exactly one action", () => {
    const calls: string[] = [];
    const act: DreamActions = {
      start: () => calls.push("start"),
      setOptions: () => calls.push("options"),
      prepare: () => calls.push("prepare"),
      run: () => calls.push("run"),
      cancelPreview: () => calls.push("cancel-preview"),
      stop: () => calls.push("stop"),
      closeReport: () => calls.push("close-report"),
      card: (c, fp) => calls.push(`${c}:${fp}`),
      open: (s) => calls.push(`open:${s.quote}`),
    };
    runDreamCall(act, { call: "prepare" });
    runDreamCall(act, { call: "not-again", fingerprint: "x" });
    runDreamCall(act, { call: "open", span });
    expect(calls).toEqual(["prepare", "not-again:x", "open:Spare socks"]);
  });
});
