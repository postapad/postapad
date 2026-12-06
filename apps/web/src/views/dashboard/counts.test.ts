import { describe, expect, it, vi } from "vitest";

const note = (id: string, o: Record<string, unknown> = {}) => ({
  id,
  rev: "r",
  titleKey: id,
  created: Date.now(),
  modified: Date.now(),
  trashedAt: null,
  archived: false,
  pinned: false,
  group: "",
  labels: [],
  ...o,
});
const notes = [
  note("a"),
  note("b", { pinned: true, group: "Work/Sub" }),
  note("c", { archived: true }),
  note("d", { trashedAt: 1 }),
  note("e", { group: "Work" }),
];
vi.mock("./notes-state", () => ({
  allEntries: () => notes,
  getNotesState: () => ({ revision: 1 }),
  useNotesRevision: () => undefined,
}));

import { navCount } from "./counts";

describe("navCount", () => {
  it("counts the views", () => {
    expect(navCount({ kind: "all" })).toBe(3);
    expect(navCount({ kind: "pinned" })).toBe(1);
    expect(navCount({ kind: "archive" })).toBe(1);
    expect(navCount({ kind: "trash" })).toBe(1);
  });
  it("counts a top-level group with its subgroups", () => {
    expect(navCount({ group: "Work" })).toBe(2);
    expect(navCount({ group: "None" })).toBe(0);
  });
});
