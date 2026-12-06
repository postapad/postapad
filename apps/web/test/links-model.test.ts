import { describe, expect, it } from "vitest";
import { createBacklinkIndex, findLinks, type LinkSource, type Ulid } from "@postapad/core";
import { buildLinkLists, type LinkEntry } from "../src/views/links/model";

const entry = (id: string, title: string, over: Partial<LinkEntry> = {}): LinkEntry => ({
  id,
  title,
  untitled: false,
  group: "",
  trashedAt: null,
  archived: false,
  ...over,
});
const src = (e: LinkEntry, body: string): LinkSource => ({
  key: e.id,
  id: e.id as Ulid,
  title: e.title,
  trashed: e.trashedAt !== null,
  links: findLinks(body).notes,
});

describe("buildLinkLists", () => {
  const a = entry("01JFD3Q8ZK7W2N5V9XGMRT4B6C", "Alpha");
  const b = entry("01JFD3Q8ZK7W2N5V9XGMRT4B6D", "Beta", { archived: true });
  const c = entry("01JFD3Q8ZK7W2N5V9XGMRT4B6E", "alpha");
  const d = entry("01JFD3Q8ZK7W2N5V9XGMRT4B6F", "Gone", { trashedAt: 5 });
  const index = createBacklinkIndex([
    src(a, "[[Plan]] [[Plan]]"),
    src(b, "[[Plan]]"),
    src(c, ""),
    src(d, ""),
  ]);

  it("lists wanted targets with distinct linking notes, orphans without trash, duplicate titles", () => {
    const l = buildLinkLists([a, b, c, d], index, { includeArchived: false });
    expect(l.wanted.map((w) => [w.target, w.notes.map((n) => n.title)])).toEqual([
      ["Plan", ["Alpha", "Beta"]],
    ]);
    // Alpha and alpha share a title, so the title key is linked by nobody but both stay orphans; Beta is archived.
    expect(l.orphans.map((n) => n.title)).toEqual(["alpha", "Alpha"]);
    expect(l.duplicates.map((x) => [x.key, x.notes.length])).toEqual([["alpha", 2]]);
  });

  it("archived orphans only on request", () => {
    const l = buildLinkLists([a, b, c, d], index, { includeArchived: true });
    expect(l.orphans.map((n) => n.title).sort()).toEqual(["Alpha", "Beta", "alpha"]);
  });
});
