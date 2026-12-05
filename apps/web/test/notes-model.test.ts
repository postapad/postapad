import { describe, expect, it } from "vitest";
import { createNoteText, ulid, type NoteRecord } from "@postapad/core";
import { MemoryBackend } from "@postapad/core";
import {
  buildEntry,
  countViews,
  entryFromSummary,
  formatModified,
  inView,
  normalizeForSearch,
  parseQuery,
  selectNotes,
  sortEntries,
  withText,
  type NoteEntry,
} from "../src/notes/model";

async function entry(
  body: string,
  meta: { created?: string; pinned?: boolean; archived?: boolean; title?: string } = {},
  modified = 1000,
  trashed = false,
): Promise<NoteEntry> {
  const b = new MemoryBackend({ now: () => modified });
  const id = ulid();
  const created = meta.created ?? "2026-01-01T00:00:00Z";
  const sum = await b.create(createNoteText({ id, created, updated: created, ...meta }, body));
  if (trashed) await b.trash(id);
  return buildEntry(await b.read(sum.id));
}

describe("entries", () => {
  it("derives the title from the first line and flags untitled notes", async () => {
    const e = await entry("# Shopping list\nmilk");
    expect(e.title).toBe("Shopping list");
    expect(e.untitled).toBe(false);
    expect((await entry("")).untitled).toBe(true);
    expect((await entry("", { title: "Named" })).title).toBe("Named");
  });

  it("reads pinned/archived and created time", async () => {
    const e = await entry("x", { pinned: true, archived: true, created: "2026-02-03T04:05:06Z" });
    expect(e.pinned && e.archived).toBe(true);
    expect(e.created).toBe(Date.parse("2026-02-03T04:05:06Z"));
  });
});

describe("views", () => {
  it("separates notes, archive and trash", async () => {
    const live = await entry("a");
    const arch = await entry("b", { archived: true });
    const trash = await entry("c", {}, 1000, true);
    expect([live, arch, trash].map((e) => inView(e, "notes"))).toEqual([true, false, false]);
    expect([live, arch, trash].map((e) => inView(e, "archive"))).toEqual([false, true, false]);
    expect([live, arch, trash].map((e) => inView(e, "trash"))).toEqual([false, false, true]);
    expect(countViews([live, arch, trash])).toEqual({ notes: 1, archive: 1, trash: 1 });
  });
});

describe("sort", () => {
  it("orders by modified, created, title; pinned first", async () => {
    const a = await entry("Banana", { created: "2026-01-03T00:00:00Z" }, 1000);
    const b = await entry("apple", { created: "2026-01-01T00:00:00Z" }, 3000);
    const c = await entry("Cherry 10", { created: "2026-01-02T00:00:00Z", pinned: true }, 2000);
    const ids = (s: NoteEntry[]) => s.map((e) => e.title);
    expect(ids(sortEntries([a, b, c], "modified"))).toEqual(["Cherry 10", "apple", "Banana"]);
    expect(ids(sortEntries([a, b, c], "created"))).toEqual(["Cherry 10", "Banana", "apple"]);
    expect(ids(sortEntries([a, b, c], "title"))).toEqual(["Cherry 10", "apple", "Banana"]);
    const unpinned = [a, b, { ...c, pinned: false }];
    expect(ids(sortEntries(unpinned, "title"))).toEqual(["apple", "Banana", "Cherry 10"]);
  });

  it("sorts Korean titles and numbers naturally", async () => {
    const x = await entry("가나다");
    const y = await entry("나");
    const n2 = await entry("note 2");
    const n10 = await entry("note 10");
    expect(sortEntries([n10, n2], "title").map((e) => e.title)).toEqual(["note 2", "note 10"]);
    expect(sortEntries([y, x], "title").map((e) => e.title)).toEqual(["가나다", "나"]);
  });
});

describe("search", () => {
  it("matches title and body, case-insensitively, all terms", async () => {
    const a = await entry("Trip plan\nbook the train to Busan");
    const b = await entry("Recipes\nkimchi stew");
    expect(selectNotes([a, b], "notes", "modified", "train busan")).toEqual([a]);
    expect(selectNotes([a, b], "notes", "modified", "TRIP")).toEqual([a]);
    expect(selectNotes([a, b], "notes", "modified", "")).toHaveLength(2);
    expect(selectNotes([a, b], "notes", "modified", "zzz")).toEqual([]);
  });

  it("ignores the frontmatter", async () => {
    const a = await entry("hello", { title: undefined });
    expect(selectNotes([a], "notes", "modified", "created")).toEqual([]);
  });

  it("is Hangul-safe: NFD input matches NFC text and vice versa", async () => {
    const a = await entry("한글 메모\n김치찌개 레시피");
    const nfd = "김치찌개".normalize("NFD");
    expect(nfd).not.toBe("김치찌개");
    expect(selectNotes([a], "notes", "modified", nfd)).toEqual([a]);
    expect(selectNotes([a], "notes", "modified", "한글")).toEqual([a]);
    expect(selectNotes([a], "notes", "modified", "한")).toEqual([a]);
    const d = await entry("한글 메모".normalize("NFD"));
    expect(selectNotes([d], "notes", "modified", "한글")).toEqual([d]);
    expect(normalizeForSearch("ＡＢ")).not.toBe("");
  });

  it("puts title hits before body-only hits and honors the view", async () => {
    const body = await entry("Other\nmentions apple here", {}, 9000);
    const title = await entry("apple pie", {}, 1000);
    const arch = await entry("apple archived", { archived: true });
    expect(selectNotes([body, title, arch], "notes", "modified", "apple")).toEqual([title, body]);
    expect(selectNotes([body, title, arch], "archive", "modified", "apple")).toEqual([arch]);
  });

  it("splits queries on whitespace", () => {
    expect(parseQuery("  A  b\tc ")).toEqual(["a", "b", "c"]);
    expect(parseQuery("   ")).toEqual([]);
  });

  it("stays fast on 10k entries", async () => {
    const base = await entry("lorem ipsum 한국어 본문");
    const many: NoteEntry[] = Array.from({ length: 10_000 }, (_, i) => ({
      ...base,
      id: `N${i}`,
      haystack: `title ${i}\nlorem ipsum dolor ${i} 한국어 본문`,
      modified: i,
    }));
    const t0 = performance.now();
    const r = selectNotes(many, "notes", "modified", "한국어 dolor 99");
    expect(performance.now() - t0).toBeLessThan(300);
    expect(r.length).toBeGreaterThan(0);
  });
});

describe("formatModified", () => {
  it("shows time today and a date otherwise", () => {
    const now = Date.UTC(2026, 5, 15, 12);
    const today = formatModified(now - 60_000, now, "en-US");
    expect(today).toMatch(/\d/);
    expect(formatModified(Date.UTC(2026, 0, 2, 12), now, "en-US")).toMatch(/Jan/);
    expect(formatModified(Date.UTC(2024, 0, 2, 12), now, "en-US")).toMatch(/2024/);
  });
});

it("record type is accepted by buildEntry", async () => {
  const b = new MemoryBackend();
  const id = ulid();
  await b.create(
    createNoteText({ id, created: "2026-01-01T00:00:00Z", updated: "2026-01-01T00:00:00Z" }),
  );
  const rec: NoteRecord = await b.read(id);
  expect(buildEntry(rec).id).toBe(id);
});

describe("entries from summaries", () => {
  it("match the full entry except for the search text, which comes later", async () => {
    const b = new MemoryBackend();
    const id = ulid();
    const text = createNoteText(
      { id, created: "2026-01-01T00:00:00Z", updated: "2026-01-01T00:00:00Z", pinned: true },
      "# Plan\nbody words",
    );
    await b.create(text);
    const [sum] = await b.list();
    const quick = entryFromSummary(sum!);
    const full = buildEntry(await b.read(id));
    expect({ ...quick, haystack: full.haystack }).toEqual(full);
    expect(quick.haystack).toBeNull();
    expect(withText(quick, text)).toEqual(full);
    expect(entryFromSummary({ ...sum!, title: null }).untitled).toBe(true);
  });

  it("an entry without search text matches on its title only", async () => {
    const full = await entry("# Plan\nbody words");
    const quick: NoteEntry = { ...full, haystack: null };
    expect(selectNotes([quick], "notes", "modified", "plan")).toEqual([quick]);
    expect(selectNotes([quick], "notes", "modified", "words")).toEqual([]);
    expect(selectNotes([full], "notes", "modified", "words")).toEqual([full]);
  });
});
