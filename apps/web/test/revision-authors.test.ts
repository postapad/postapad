// Revision authors in the history dialog: distinct authors and their colour slots, the author filter and the
// "Changed by" line of a diff (revisions/authors.ts, DOM-free).
import type { RevisionAuthor, RevisionInfo } from "@postapad/core";
import { describe, expect, it } from "vitest";
import { AUTHOR_COUNT, authorSlot } from "../src/editor/collab/authors";
import {
  authorKey,
  diffAuthors,
  filterRevisions,
  hasAuthor,
  historyAuthors,
  revisionAuthors,
  type HistoryAuthor,
} from "../src/revisions/authors";

const dev = (deviceId: string, name: string): RevisionAuthor => ({
  kind: "device",
  deviceId,
  name,
});
const ext = (name: string): RevisionAuthor => ({ kind: "external", deviceId: null, name });

let n = 0;
function rev(authors?: readonly RevisionAuthor[], noteRev = `r${++n}`): RevisionInfo {
  return {
    id: `rev-${++n}`,
    noteId: "01J0000000000000000000000A" as RevisionInfo["noteId"],
    at: 1_700_000_000_000 + n,
    noteRev,
    size: 10,
    reason: "manual",
    restoredFrom: null,
    ...(authors ? { authors } : {}),
  };
}
const mapOf = (list: readonly HistoryAuthor[]) => new Map(list.map((a) => [a.key, a]));

/** Two device ids whose default slots are the same (found by search, so the test does not depend on the hash). */
function collidingIds(): [string, string] {
  const bySlot = new Map<number, string>();
  for (let i = 0; ; i++) {
    const id = `device-${i}`;
    const slot = authorSlot(id);
    const other = bySlot.get(slot);
    if (other !== undefined) return [other, id];
    bySlot.set(slot, id);
  }
}

describe("authorKey", () => {
  it("is the device id for a device, whatever its name", () => {
    expect(authorKey(dev("d1", "Ann"))).toBe(authorKey(dev("d1", "Ann (renamed)")));
    expect(authorKey(dev("d1", "Ann"))).not.toBe(authorKey(dev("d2", "Ann")));
  });
  it("uses kind and name when there is no device id", () => {
    expect(authorKey(ext("git"))).toBe(authorKey(ext("git")));
    expect(authorKey(ext("git"))).not.toBe(authorKey(ext("other")));
    expect(authorKey(ext(""))).not.toBe(authorKey({ kind: "server", deviceId: null, name: "" }));
  });
});

describe("historyAuthors", () => {
  it("lists each author once, newest first, with the newest name and a count", () => {
    // Newest first, as listRevisions returns them.
    const revisions = [
      rev([dev("d1", "Ann (laptop)")]),
      rev([dev("d2", "Bo"), dev("d1", "Ann")]),
      rev(),
      rev([dev("d1", "Ann"), dev("d1", "Ann")]), // listed twice in one revision: counts once
    ];
    const list = historyAuthors(revisions);
    expect(list.map((a) => [a.deviceId, a.name, a.count])).toEqual([
      ["d1", "Ann (laptop)", 3],
      ["d2", "Bo", 1],
    ]);
  });

  it("gives a device the same slot live presence gives it", () => {
    const [a] = historyAuthors([rev([dev("dev-x", "X")])]);
    expect(a!.slot).toBe(authorSlot("dev-x"));
  });

  it("gives a later author whose slot is taken the next free one, keeping the earlier author's", () => {
    const [first, second] = collidingIds();
    const older = rev([dev(first, "First")]);
    const newer = rev([dev(second, "Second")]);
    const list = historyAuthors([newer, older]);
    const slotOf = (id: string) => list.find((a) => a.deviceId === id)!.slot;
    expect(slotOf(first)).toBe(authorSlot(first));
    expect(slotOf(second)).toBe((authorSlot(first) % AUTHOR_COUNT) + 1);
    // A newer revision by a third device does not change either colour.
    const again = historyAuthors([rev([dev("someone-else", "Z")]), newer, older]);
    expect(again.find((a) => a.deviceId === first)!.slot).toBe(slotOf(first));
    expect(again.find((a) => a.deviceId === second)!.slot).toBe(slotOf(second));
  });

  it("shares slots once every slot is taken, and gives no slot to an author without a device id", () => {
    const many = Array.from({ length: AUTHOR_COUNT + 2 }, (_, i) => dev(`d${i}`, `P${i}`));
    const list = historyAuthors([rev([...many, ext("git")])]);
    const slots = list.filter((a) => a.deviceId !== null).map((a) => a.slot);
    expect(new Set(slots).size).toBe(AUTHOR_COUNT);
    for (const s of slots) expect(s).toBeGreaterThanOrEqual(1);
    expect(list.find((a) => a.kind === "external")!.slot).toBeNull();
  });

  it("is empty when no revision records authors", () => {
    expect(historyAuthors([rev(), rev()])).toEqual([]);
    expect(historyAuthors([rev([])])).toEqual([]);
  });
});

describe("filter", () => {
  const a = rev([dev("d1", "Ann")]);
  const b = rev([dev("d2", "Bo"), ext("git")]);
  const unknown = rev();
  const all = [a, b, unknown];

  it("shows every revision without a filter", () => {
    expect(filterRevisions(all, null)).toBe(all);
  });
  it("shows only the revisions that record the author; unknown ones never match", () => {
    expect(filterRevisions(all, authorKey(dev("d1", "")))).toEqual([a]);
    expect(filterRevisions(all, authorKey(ext("git")))).toEqual([b]);
    expect(hasAuthor(unknown, authorKey(dev("d1", "")))).toBe(false);
  });
  it("maps a revision's authors to the dialog's entries in stored order", () => {
    const map = mapOf(historyAuthors(all));
    expect(revisionAuthors(b, map).map((h) => h.name)).toEqual(["Bo", "git"]);
    expect(revisionAuthors(unknown, map)).toEqual([]);
  });
});

describe("diffAuthors", () => {
  it("names the chosen revision's authors against the one before it", () => {
    const revisions = [rev([dev("d2", "Bo")]), rev([dev("d1", "Ann"), dev("d2", "Bo")]), rev()];
    const map = mapOf(historyAuthors(revisions));
    const r = diffAuthors(revisions, 1, "previous", map, true);
    expect(r?.authors.map((h) => h.name)).toEqual(["Ann", "Bo"]);
    expect(r?.partial).toBe(false);
    expect(diffAuthors(revisions, 2, "previous", map, true)).toBeNull();
  });

  it("names the authors of every newer revision against the current note, oldest first", () => {
    const newest = rev([dev("d3", "Cy")]);
    const middle = rev([dev("d2", "Bo")]);
    const chosen = rev([dev("d1", "Ann")]);
    const revisions = [newest, middle, chosen];
    const map = mapOf(historyAuthors(revisions));
    const r = diffAuthors(revisions, 2, "current", map, true);
    expect(r?.authors.map((h) => h.name)).toEqual(["Bo", "Cy"]);
    expect(r?.partial).toBe(false);
  });

  it("is partial when a newer revision has no authors or the note changed after the newest one", () => {
    const revisions = [rev(), rev([dev("d2", "Bo")]), rev([dev("d1", "Ann")])];
    const map = mapOf(historyAuthors(revisions));
    expect(diffAuthors(revisions, 2, "current", map, true)?.partial).toBe(true);
    const clean = [rev([dev("d2", "Bo")]), rev([dev("d1", "Ann")])];
    const map2 = mapOf(historyAuthors(clean));
    expect(diffAuthors(clean, 1, "current", map2, false)?.partial).toBe(true);
  });

  it("says nothing for the newest revision against the note, or a missing index", () => {
    const revisions = [rev([dev("d1", "Ann")])];
    const map = mapOf(historyAuthors(revisions));
    expect(diffAuthors(revisions, 0, "current", map, false)).toBeNull();
    expect(diffAuthors(revisions, 5, "previous", map, true)).toBeNull();
  });
});
