import { describe, expect, it } from "vitest";
import {
  parseGroupsMessage,
  takeSnapshot,
  type GroupsMessage,
  type GroupsSnapshot,
} from "./groups-protocol";
import { paneWindowUrl, parsePaneWindowSearch, parseWindowsMessage } from "../windows/route";

const snap = (rev: number): GroupsSnapshot => ({
  rev,
  rows: [{ path: "A", name: "A", depth: 0, count: 1 }],
  groups: ["A"],
  notes: [["A", [{ id: "01", title: "x" }]]],
  loose: 2,
  filter: null,
  selectedId: null,
  writable: true,
  expanded: ["A"],
  overviews: ["A"],
  prefs: { sort: "title-asc", pins: { A: 900 }, low: [], order: {} },
});

describe("parseGroupsMessage", () => {
  it("accepts every message of the protocol", () => {
    const ok: GroupsMessage[] = [
      { kind: "hello" },
      { kind: "do", id: 3, change: { op: "new-note", group: "A" } },
      { kind: "do", id: 4, change: { op: "prefs", patch: { groupNoteSort: "manual" } } },
      { kind: "do", id: 5, change: { op: "overview", path: "A/B" } },
      { kind: "show", noteId: "01ABC" },
      { kind: "filter", path: "A/B" },
      { kind: "filter", path: null },
      { kind: "expand", paths: ["A", "A/B"] },
      { kind: "do", id: 1, change: { op: "rename", from: "A", to: "B" } },
      { kind: "do", id: 2, change: { op: "move-note", noteId: "01", dest: "" } },
      { kind: "done", id: 1, ok: true },
      { kind: "done", id: 2, ok: false, refused: false, code: "already-exists" },
      { kind: "snapshot", ...snap(1) },
      { kind: "main-gone" },
      { kind: "close" },
      { kind: "focus" },
    ];
    for (const m of ok) expect(parseGroupsMessage(JSON.parse(JSON.stringify(m)))).toEqual(m);
  });
  it("drops anything malformed or unknown", () => {
    const bad: unknown[] = [
      null,
      "x",
      [],
      {},
      { kind: "nope" },
      { kind: "show" },
      { kind: "show", noteId: 3 },
      { kind: "filter", path: 5 },
      { kind: "expand", paths: "A" },
      { kind: "expand", paths: [1] },
      { kind: "snapshot", ...snap(1), expanded: [1] },
      { kind: "do", id: "1", change: { op: "create", path: "A" } },
      { kind: "do", id: 1, change: { op: "delete-everything" } },
      { kind: "do", id: 1, change: { op: "rename", from: "A" } },
      { kind: "done", id: 1, ok: false, refused: false, code: "made-up" },
      { kind: "snapshot", ...snap(1), rows: [{ path: 1 }] },
      { kind: "snapshot", ...snap(1), notes: [["A", [{ id: 1, title: "x" }]]] },
      { kind: "snapshot", ...snap(1), rev: 1.5 },
      { kind: "snapshot", ...snap(1), writable: "yes" },
    ];
    for (const m of bad) expect(parseGroupsMessage(m)).toBeNull();
  });
});

describe("the windows channel", () => {
  it("carries group messages and drops a pane it does not know", () => {
    expect(parseWindowsMessage({ type: "pane", pane: "groups", msg: { kind: "hello" } })).toEqual({
      type: "pane",
      pane: "groups",
      msg: { kind: "hello" },
    });
    expect(parseWindowsMessage({ type: "pane", pane: "notes", msg: { kind: "hello" } })).toBeNull();
    expect(parseWindowsMessage({ type: "pane", pane: "groups", msg: { kind: "x" } })).toBeNull();
  });
});

describe("takeSnapshot", () => {
  it("takes a newer snapshot and a restart (rev 1), ignores an older or repeated one", () => {
    expect(takeSnapshot(null, snap(5))).toEqual(snap(5));
    expect(takeSnapshot(snap(5), snap(6))).toEqual(snap(6));
    expect(takeSnapshot(snap(5), snap(5))).toBeNull();
    expect(takeSnapshot(snap(5), snap(3))).toBeNull();
    expect(takeSnapshot(snap(5), snap(1))).toEqual(snap(1));
  });
});

describe("pane window address", () => {
  it("round-trips and only names windowable panes", () => {
    const url = paneWindowUrl("http://localhost/app/", "groups");
    expect(parsePaneWindowSearch(new URL(url).search)).toBe("groups");
    expect(parsePaneWindowSearch("?view=pane&pane=notes")).toBeNull();
    expect(parsePaneWindowSearch("?view=note&pane=groups")).toBeNull();
    expect(parsePaneWindowSearch("")).toBeNull();
  });
});
