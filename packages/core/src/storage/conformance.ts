// Conformance suite for `StorageBackend` implementations (docs/STORAGE.md).
// A backend is done when every case passes. The suite is test-runner neutral:
// `defineStorageConformance` registers the cases with any `describe`/`it` pair
// (Vitest, Mocha, node:test, ...), and `runStorageConformance` runs them directly.
// Pure TypeScript: no DOM, Node or Electron APIs; no test framework import.

import { isUlid, ulid } from "../format/ulid";
import { contentHash, parseLedgerLine } from "../ledger/format";
import { verifyBackendLedger } from "../ledger/writer";
import { StorageError, isStorageError, type StorageErrorCode } from "./errors";
import type {
  NoteSummary,
  RevisionAuthor,
  RevisionInfo,
  StorageBackend,
  StorageEvent,
} from "./types";
import { utf8Length } from "./validate";

/** How the suite gets backends. Every backend from `create` must start empty. */
export interface ConformanceHarness {
  /** A new, empty backend. */
  create(): Promise<StorageBackend>;
  /**
   * A second, open instance over the same data as `backend` (like a second tab).
   * Enables the cross-instance cases; needed when `capabilities.externalChanges`.
   */
  peer?(backend: StorageBackend): Promise<StorageBackend>;
  /**
   * Closes `backend` and opens the same data again (like a reload).
   * Enables the persistence cases; needed when `capabilities.persistent`.
   */
  reopen?(backend: StorageBackend): Promise<StorageBackend>;
  /** Called after each case with every instance it opened (already closed); delete the data. */
  dispose?(backends: readonly StorageBackend[]): Promise<void>;
}

/** The part of a test runner the suite needs. */
export interface ConformanceTestApi {
  describe(name: string, fn: () => void): void;
  it(name: string, fn: () => Promise<void>): void;
  /** Registers a pending case (for Vitest: `it.todo`). Without it, pending cases are not registered. */
  todo?(name: string): void;
}

export interface CaseContext {
  /** Fresh, empty backend for this case. */
  readonly backend: StorageBackend;
  /** `harness.peer` for this case's backend; `null` when the harness has none. */
  peer(): Promise<StorageBackend | null>;
  /** `harness.reopen`; `null` when the harness has none. */
  reopen(backend: StorageBackend): Promise<StorageBackend | null>;
}

export interface ConformanceCase {
  readonly group: string;
  readonly name: string;
  /**
   * Set while the contract of this case is specified but not yet required: the reason, e.g. the
   * operation that is still a stub. Runners skip pending cases; the field is removed when they pass.
   */
  readonly pending?: string;
  run(ctx: CaseContext): Promise<void>;
}

export interface ConformanceResult {
  readonly name: string;
  /** `true` when the case passed or is pending (not run). */
  readonly ok: boolean;
  /** Set when the case is pending and was not run. */
  readonly pending?: true;
  readonly error?: unknown;
}

// ---------------------------------------------------------------------------
// Assertions (local, so the suite has no framework dependency)

class ConformanceFailure extends Error {
  override readonly name = "ConformanceFailure";
}

function fail(message: string): never {
  throw new ConformanceFailure(message);
}

function show(value: unknown): string {
  if (typeof value === "string") {
    const json = JSON.stringify(value.length > 120 ? value.slice(0, 120) + "…" : value);
    return `${json} (length ${value.length})`;
  }
  try {
    return JSON.stringify(value);
  } catch {
    return String(value);
  }
}

function check(condition: unknown, message: string): asserts condition {
  if (!condition) fail(message);
}

function same<T>(actual: T, expected: T, what: string): void {
  if (!Object.is(actual, expected))
    fail(`${what}: expected ${show(expected)}, got ${show(actual)}`);
}

/** JSON text with object keys in sorted order: the order a backend happens to build an object in is not part of it. */
function canonicalJson(value: unknown): string {
  return JSON.stringify(value, (_key, v: unknown) =>
    v !== null && typeof v === "object" && !Array.isArray(v)
      ? Object.fromEntries(Object.entries(v).sort(([x], [y]) => (x < y ? -1 : x > y ? 1 : 0)))
      : v,
  );
}

function sameJson(actual: unknown, expected: unknown, what: string): void {
  const a = canonicalJson(actual);
  const e = canonicalJson(expected);
  if (a !== e) fail(`${what}: expected ${e}, got ${a}`);
}

/** Exact text comparison with the first differing UTF-16 index in the message. */
function sameText(actual: string, expected: string, what: string): void {
  if (actual === expected) return;
  let i = 0;
  while (i < actual.length && i < expected.length && actual[i] === expected[i]) i++;
  fail(
    `${what}: text differs at index ${i} (expected length ${expected.length}, got ${actual.length}); ` +
      `expected ${show(expected.slice(i, i + 20))}, got ${show(actual.slice(i, i + 20))}`,
  );
}

async function rejects(
  promise: Promise<unknown> | (() => Promise<unknown>),
  code: StorageErrorCode,
  what: string,
): Promise<StorageError> {
  try {
    await (typeof promise === "function" ? promise() : promise);
  } catch (error) {
    if (isStorageError(error, code)) return error;
    const got = error instanceof StorageError ? `StorageError(${error.code})` : show(String(error));
    return fail(`${what}: expected StorageError(${code}), got ${got}`);
  }
  return fail(`${what}: expected StorageError(${code}), but it resolved`);
}

function bytesEqual(a: Uint8Array, b: Uint8Array): boolean {
  if (a.byteLength !== b.byteLength) return false;
  for (let i = 0; i < a.byteLength; i++) if (a[i] !== b[i]) return false;
  return true;
}

interface TimerHost {
  setTimeout(fn: () => void, ms: number): unknown;
}

function delay(ms: number): Promise<void> {
  const host = globalThis as unknown as Partial<TimerHost>;
  if (typeof host.setTimeout !== "function") return Promise.resolve();
  return new Promise((resolve) => host.setTimeout!(resolve, ms));
}

async function waitFor(condition: () => boolean, what: string, timeoutMs = 3000): Promise<void> {
  for (let waited = 0; !condition(); waited += 10) {
    if (waited >= timeoutMs) fail(`${what}: timed out after ${timeoutMs} ms`);
    await delay(10);
  }
}

// ---------------------------------------------------------------------------
// Test data

const FRONTMATTER_TIMES =
  "created: 2026-12-05T10:00:00+09:00\nupdated: 2026-12-05T10:00:00+09:00\n";

/** A note text with the given id, extra frontmatter lines (LF) and body. */
function noteText(id: string, body = "Body\n", extra = ""): string {
  return `---\nid: ${id}\n${FRONTMATTER_TIMES}${extra}postapad: 1\n---\n${body}`;
}

interface Sample {
  readonly name: string;
  text(id: string): string;
}

/** Texts every backend must store byte for byte. All carry a valid id. */
const SAMPLES: readonly Sample[] = [
  { name: "LF", text: (id) => noteText(id, "# Title\n\nLine one\nLine two\n") },
  {
    name: "CRLF everywhere",
    text: (id) => noteText(id, "# 제목\n\n- [ ] 할 일\n").replace(/\n/g, "\r\n"),
  },
  { name: "BOM + CRLF", text: (id) => "﻿" + noteText(id, "BOM body\n").replace(/\n/g, "\r\n") },
  { name: "lone CR and mixed endings", text: (id) => noteText(id, "a\rb\r\nc\nd\r") },
  { name: "no final newline", text: (id) => noteText(id, "last line without newline") },
  { name: "empty body", text: (id) => noteText(id, "") },
  {
    name: "Korean NFC and NFD",
    text: (id) => noteText(id, `한글 메모 [라벨]\n${"한글 자모".normalize("NFD")}\n`),
  },
  {
    name: "--- in body and unclosed fence",
    text: (id) => noteText(id, "intro\n---\nnot frontmatter\n---\n```js\nconst x = 1;\n"),
  },
  {
    name: "unknown frontmatter keys, comments, odd spacing",
    text: (id) =>
      `---\n# leading comment\nx-custom:   keep  # trailing\nid:  ${id}\nnested:\n  deep: [1, 2]\n` +
      `${FRONTMATTER_TIMES}title: "Quoted: title"\ntopics: [b, a]\nfuture_key: |\n  block\n  text\npostapad: 1\n---\nBody\n`,
  },
  { name: "lower-case id", text: (id) => noteText(id.toLowerCase(), "lower id\n") },
  {
    name: "astral, ZWJ, NUL, tabs, trailing spaces",
    text: (id) => noteText(id, "👩‍💻 emoji 𝄞\n\ttab\u0000nul  \n  \n"),
  },
  {
    name: "unsupported version (read-only)",
    text: (id) => noteText(id, "future\n").replace("postapad: 1", "postapad: 2"),
  },
  { name: "1 MiB body", text: (id) => noteText(id, "가나다라 abcd\n".repeat(65536)) },
];

/** Texts `write` must accept as-is even though they have no usable id. */
const ID_LESS_TEXTS: readonly (readonly [string, string])[] = [
  ["empty", ""],
  ["no frontmatter", "just text, no frontmatter\n"],
  ["invalid frontmatter", "---\nid: [unclosed\n---\nbody\n"],
  ["invalid id", "---\nid: not-a-ulid\n---\nbody\n"],
  ["half-typed frontmatter", "---\nid: 01J\n"],
];

function newId(): string {
  return ulid();
}

async function createNote(
  backend: StorageBackend,
  body = "Body\n",
  group?: string,
): Promise<{ id: string; text: string; summary: NoteSummary }> {
  const id = newId();
  const text = noteText(id, body);
  const summary = await backend.create(text, group === undefined ? {} : { group });
  return { id, text, summary };
}

function recorder(backend: StorageBackend): { events: StorageEvent[]; stop: () => void } {
  const events: StorageEvent[] = [];
  const stop = backend.watch((e) => events.push(e));
  return { events, stop };
}

function noteEvents(events: readonly StorageEvent[]): string[] {
  return events.flatMap((e) =>
    e.kind === "note" ? [`${e.change}:${e.id}:${e.rev}:${e.origin}`] : [],
  );
}

// ---------------------------------------------------------------------------
// Cases

const cases: ConformanceCase[] = [];
function test(group: string, name: string, run: (ctx: CaseContext) => Promise<void>): void {
  cases.push({ group, name, run });
}
// ---- capabilities, basics

test("basics", "declares capabilities", async ({ backend }) => {
  const caps = backend.capabilities;
  check(
    typeof caps.kind === "string" && caps.kind !== "",
    "capabilities.kind is a non-empty string",
  );
  for (const flag of [
    "persistent",
    "folders",
    "fileNames",
    "blobs",
    "externalChanges",
    "vaultFiles",
    "revisions",
  ] as const) {
    same(typeof caps[flag], "boolean", `capabilities.${flag} type`);
  }
});

test("basics", "a new backend is empty", async ({ backend }) => {
  sameJson(await backend.list(), [], "list()");
  sameJson(await backend.list({ in: "trash" }), [], "list({in: trash})");
  sameJson(await backend.listGroups(), [], "listGroups()");
});

test("basics", "a closed backend rejects calls with unavailable", async ({ backend }) => {
  await backend.close();
  await rejects(backend.list(), "unavailable", "list after close");
  await rejects(backend.read(newId()), "unavailable", "read after close");
  await rejects(backend.readMany([newId()]), "unavailable", "readMany after close");
  await backend.close(); // idempotent
});

// ---- byte-exact storage

test("exact text", "create + read return every sample byte for byte", async ({ backend }) => {
  for (const sample of SAMPLES) {
    const id = newId();
    const text = sample.text(id);
    const summary = await backend.create(text);
    same(summary.id, id.toUpperCase(), `${sample.name}: summary.id`);
    same(summary.size, utf8Length(text), `${sample.name}: summary.size (UTF-8 bytes)`);
    const record = await backend.read(id);
    sameText(record.text, text, `${sample.name}: read().text`);
    same(record.rev, summary.rev, `${sample.name}: read().rev`);
  }
  const listed = await backend.list();
  same(listed.length, SAMPLES.length, "list() length");
});

test("exact text", "write stores every sample byte for byte", async ({ backend }) => {
  const { id, summary } = await createNote(backend);
  let rev = summary.rev;
  for (const sample of SAMPLES) {
    const text = sample.text(id);
    const written = await backend.write(id, text, { expectedRev: rev });
    rev = written.rev;
    sameText((await backend.read(id)).text, text, `${sample.name}: read after write`);
    same(written.size, utf8Length(text), `${sample.name}: size`);
  }
});

test(
  "exact text",
  "write never rejects a text for its content and keeps the id",
  async ({ backend }) => {
    const { id, summary } = await createNote(backend);
    let rev = summary.rev;
    for (const [name, text] of ID_LESS_TEXTS) {
      const written = await backend.write(id, text, { expectedRev: rev });
      rev = written.rev;
      same(written.id, id.toUpperCase(), `${name}: id stays`);
      same(written.textId, null, `${name}: textId`);
      const record = await backend.read(id);
      sameText(record.text, text, `${name}: read after write`);
    }
    const other = newId();
    const written = await backend.write(id, noteText(other), { expectedRev: rev });
    same(written.id, id.toUpperCase(), "id after writing a text with another id");
    same(written.textId, other.toUpperCase(), "textId reports the id in the text");
  },
);

test(
  "exact text",
  "text with a lone surrogate is rejected and the stored text kept",
  async ({ backend }) => {
    const { id, text, summary } = await createNote(backend);
    await rejects(
      backend.write(id, noteText(id, "broken \uD800 surrogate\n"), { expectedRev: summary.rev }),
      "invalid-input",
      "write with lone surrogate",
    );
    await rejects(
      backend.create(noteText(newId(), "\uDC00")),
      "invalid-input",
      "create with lone surrogate",
    );
    sameText((await backend.read(id)).text, text, "stored text after rejected write");
    same(summary.rev, (await backend.read(id)).rev, "rev after rejected write");
  },
);

test("exact text", "summaries reflect the stored text without changing it", async ({ backend }) => {
  const id = newId();
  const text = noteText(
    id,
    "Body\n",
    'title: "Shopping: list"\ntopics: [ideas, postapad]\npinned: true\nx-unknown: kept\n',
  );
  await backend.create(text);
  const [s] = await backend.list();
  check(s !== undefined, "one summary listed");
  same(s.frontmatter, "valid", "frontmatter");
  same(s.metadata.title, "Shopping: list", "metadata.title");
  sameJson(s.metadata.topics, ["ideas", "postapad"], "metadata.topics");
  same(s.metadata.pinned, true, "metadata.pinned");
  same(s.textId, id.toUpperCase(), "textId");
  same(s.readOnly, null, "readOnly");
  same(s.trashedAt, null, "trashedAt");
  same(s.group, "", "group");
  sameText((await backend.read(id)).text, text, "text with unknown key");

  const rec = await backend.read(id);
  const invalid = await backend.write(id, "---\nid: [unclosed\n---\nbody\n", {
    expectedRev: rec.rev,
  });
  same(invalid.frontmatter, "invalid", "frontmatter after invalid write");
  const none = await backend.write(id, "plain\n", { expectedRev: invalid.rev });
  same(none.frontmatter, "none", "frontmatter after plain write");
  const ro = await backend.write(id, noteText(id).replace("postapad: 1", "postapad: 9"), {
    expectedRev: none.rev,
  });
  same(ro.readOnly, "unsupported-version", "readOnly for a newer format version");
});

test("exact text", "summaries carry the display title of the stored text", async ({ backend }) => {
  const titled = newId();
  await backend.create(noteText(titled, "# Heading\n", 'title: "Own: title"\n'));
  const derived = newId();
  const created = await backend.create(noteText(derived, "\n# 장보기 목록\n\nbody\n"));
  same(created.title, "장보기 목록", "create(): title derived from the first heading");
  const blankOwn = newId();
  await backend.create(noteText(blankOwn, "first line\n", 'title: "  "\n'));
  const none = newId();
  await backend.create(noteText(none, ""));

  const byId = new Map<string, NoteSummary>((await backend.list()).map((s) => [s.id, s]));
  same(byId.get(titled.toUpperCase())?.title, "Own: title", "frontmatter title");
  same(byId.get(derived.toUpperCase())?.title, "장보기 목록", "derived title in list()");
  same(byId.get(blankOwn.toUpperCase())?.title, "first line", "blank frontmatter title -> derived");
  same(byId.get(none.toUpperCase())?.title, null, "nothing to derive -> null");
  same((await backend.read(derived)).title, "장보기 목록", "read().title");

  // The title follows every write, also into and out of states without frontmatter.
  const rev = (await backend.read(none)).rev;
  const w1 = await backend.write(none, noteText(none, "Now titled\n"), { expectedRev: rev });
  same(w1.title, "Now titled", "title after write");
  const w2 = await backend.write(none, "", { expectedRev: w1.rev });
  same(w2.title, null, "title after writing an empty text");
  await backend.trash(titled);
  same(
    (await backend.list({ in: "trash" })).find((s) => s.id === titled.toUpperCase())?.title,
    "Own: title",
    "title of a trashed note",
  );
});

test(
  "exact text",
  "readMany returns exact texts in request order, null for missing ids",
  async (ctx) => {
    const { backend } = ctx;
    sameJson(await backend.readMany([]), [], "readMany([])");
    const notes: { id: string; text: string }[] = [];
    for (const sample of SAMPLES.slice(0, 6)) {
      const id = newId();
      const text = sample.text(id);
      await backend.create(text);
      notes.push({ id, text });
    }
    const trashed = notes[1]!;
    await backend.trash(trashed.id);
    const missing = newId();
    const ids = [notes[3]!.id.toLowerCase(), missing, ...notes.map((n) => n.id), notes[0]!.id];
    const verify = async (b: StorageBackend, what: string): Promise<void> => {
      const got = await b.readMany(ids);
      same(got.length, ids.length, `${what}: one entry per id`);
      same(got[1], null, `${what}: unknown id -> null`);
      for (let i = 0; i < ids.length; i++) {
        if (i === 1) continue;
        const rec = got[i];
        check(rec, `${what}: entry ${i} present`);
        same(rec.id, ids[i]!.toUpperCase(), `${what}: entry ${i} id (request order)`);
        const single = await b.read(ids[i]!);
        sameText(rec.text, single.text, `${what}: entry ${i} text equals read()`);
        same(rec.rev, single.rev, `${what}: entry ${i} rev equals read()`);
        same(rec.trashedAt, single.trashedAt, `${what}: entry ${i} trashedAt`);
        same(rec.title, single.title, `${what}: entry ${i} title`);
      }
      for (const n of notes) {
        const rec = got[ids.indexOf(n.id)];
        sameText(rec?.text ?? "", n.text, `${what}: exact text of ${n.id}`);
      }
      check(
        got[ids.indexOf(trashed.id)]?.trashedAt !== null,
        `${what}: trashed notes are readable`,
      );
    };
    await verify(backend, "readMany");
    await rejects(backend.readMany([notes[0]!.id, "nope"]), "invalid-input", "malformed id");
    const again = await ctx.reopen(backend);
    if (again) await verify(again, "readMany after reopen");
  },
);

// ---- identity

test(
  "identity",
  "create takes the id from the frontmatter; ids are case-insensitive",
  async ({ backend }) => {
    const id = newId();
    const summary = await backend.create(noteText(id.toLowerCase()));
    same(summary.id, id.toUpperCase(), "id is upper-case");
    same((await backend.read(id.toLowerCase())).id, id.toUpperCase(), "read with lower-case id");
    same((await backend.read(id)).id, id.toUpperCase(), "read with upper-case id");
  },
);

test(
  "identity",
  "create rejects a text without a valid id and stores nothing",
  async ({ backend }) => {
    for (const [name, text] of ID_LESS_TEXTS) {
      await rejects(backend.create(text), "invalid-input", `create(${name})`);
    }
    sameJson(await backend.list(), [], "list after rejected creates");
  },
);

test(
  "batch create",
  "createMany stores every note byte for byte, in order",
  async ({ backend }) => {
    const items = SAMPLES.map((sample, i) => ({
      text: sample.text(newId()),
      ...(i % 2 === 0 ? { group: "batch/inner" } : {}),
    }));
    const chunks: number[] = [];
    const results = await backend.createMany(items, {
      chunkSize: 2,
      onChunk: (handled) => chunks.push(handled),
    });
    same(results.length, items.length, "one result per item");
    for (let i = 0; i < items.length; i++) {
      const r = results[i]!;
      check(r.ok, `item ${i} stored`);
      const record = await backend.read(r.note.id);
      sameText(record.text, items[i]!.text, `item ${i}: text`);
      same(record.rev, r.note.rev, `item ${i}: rev`);
      same(record.group, items[i]!.group ?? "", `item ${i}: group`);
      same(r.note.size, utf8Length(items[i]!.text), `item ${i}: size`);
    }
    same((await backend.list()).length, items.length, "list() length");
    same(chunks[chunks.length - 1], items.length, "onChunk reports the total");
    const groups = await backend.listGroups();
    check(groups.includes("batch") && groups.includes("batch/inner"), "groups created");
  },
);

test(
  "batch create",
  "createMany fails a bad item alone and stores the rest",
  async ({ backend }) => {
    const existing = await createNote(backend);
    const dupe = noteText(newId(), "twice\n");
    const good = noteText(newId(), "good\n");
    const results = await backend.createMany([
      { text: "no frontmatter\n" },
      { text: good },
      { text: noteText(existing.id, "other\n") },
      { text: dupe },
      { text: dupe },
      { text: noteText(newId(), "x\uDC00") },
      { text: noteText(newId(), "bad group\n"), group: "a:b" },
    ]);
    const codes = results.map((r) => (r.ok ? "ok" : r.error.code));
    sameJson(
      codes,
      [
        "invalid-input",
        "ok",
        "already-exists",
        "ok",
        "already-exists",
        "invalid-input",
        "invalid-input",
      ],
      "per-item outcome",
    );
    sameText((await backend.read(existing.id)).text, existing.text, "existing note untouched");
    same((await backend.list()).length, 3, "only the valid notes were stored");
    sameJson(await backend.createMany([]), [], "empty batch");
  },
);

test(
  "batch create",
  "createMany emits one created event per stored note, before it resolves",
  async ({ backend }) => {
    const { events, stop } = recorder(backend);
    const texts = [0, 1, 2].map((i) => noteText(newId(), `n${i}\n`));
    const results = await backend.createMany(
      texts.map((text) => ({ text })),
      { chunkSize: 2 },
    );
    stop();
    sameJson(
      noteEvents(events),
      results.map((r) => (r.ok ? `created:${r.note.id}:${r.note.rev}:local` : "")),
      "created events in order",
    );
    await rejects(backend.create(texts[0]!), "already-exists", "ids are in use afterwards");
  },
);

test("batch create", "a batch note can be revised like any other", async ({ backend }) => {
  if (!backend.capabilities.revisions) return;
  const text = noteText(newId(), "v1\n");
  const [r] = await backend.createMany([{ text }]);
  check(r?.ok === true, "stored");
  const saved = await backend.saveRevision(r.note.id);
  same(saved.created, true, "revision created");
  sameText((await backend.readRevision(r.note.id, saved.revision.id)).text, text, "revision text");
});

test(
  "batch create",
  "a closed backend rejects createMany with unavailable",
  async ({ backend }) => {
    await backend.close();
    await rejects(backend.createMany([{ text: noteText(newId()) }]), "unavailable", "createMany");
  },
);

test(
  "identity",
  "create rejects an id in use, in any case and in the trash",
  async ({ backend }) => {
    const a = await createNote(backend);
    await rejects(backend.create(noteText(a.id, "dup\n")), "already-exists", "same id");
    await rejects(backend.create(noteText(a.id.toLowerCase())), "already-exists", "lower-case id");
    await backend.trash(a.id);
    await rejects(backend.create(noteText(a.id)), "already-exists", "id of a trashed note");
    sameText((await backend.read(a.id)).text, a.text, "original kept");
  },
);

test("identity", "read rejects unknown and malformed ids", async ({ backend }) => {
  await rejects(backend.read(newId()), "not-found", "unknown id");
  await rejects(backend.read("nope"), "invalid-input", "malformed id");
  await rejects(
    backend.write(newId(), "x", { expectedRev: "1" }),
    "not-found",
    "write to unknown id",
  );
});

// ---- optimistic concurrency

test(
  "concurrency",
  "write needs the current rev; a stale rev is a conflict",
  async ({ backend }) => {
    const { id, summary } = await createNote(backend);
    const first = await backend.write(id, noteText(id, "v2\n"), { expectedRev: summary.rev });
    check(first.rev !== summary.rev, "rev changes on write");
    const err = await rejects(
      backend.write(id, noteText(id, "stale\n"), { expectedRev: summary.rev }),
      "conflict",
      "write with stale rev",
    );
    same(err.currentRev, first.rev, "conflict.currentRev");
    sameText((await backend.read(id)).text, noteText(id, "v2\n"), "text after conflict");
    await rejects(
      backend.write(id, "x", {} as unknown as { expectedRev: string }),
      "invalid-input",
      "write without expectedRev",
    );
  },
);

test(
  "concurrency",
  "concurrent writes with the same rev: exactly one wins",
  async ({ backend }) => {
    const { id, summary } = await createNote(backend);
    const texts = ["A", "B", "C", "D"].map((x) => noteText(id, `${x}\n`));
    const results = await Promise.allSettled(
      texts.map((t) => backend.write(id, t, { expectedRev: summary.rev })),
    );
    const ok = results.filter((r) => r.status === "fulfilled");
    same(ok.length, 1, "number of successful writes");
    for (const r of results) {
      if (r.status === "rejected")
        check(isStorageError(r.reason, "conflict"), "losers get conflict");
    }
    const winner = texts[results.findIndex((r) => r.status === "fulfilled")]!;
    sameText((await backend.read(id)).text, winner, "stored text is the winner's");
  },
);

test(
  "concurrency",
  "a change gets a new rev (consecutive revs differ, equal revs mean equal state); writing the same text is a no-op",
  async ({ backend }) => {
    const { id, text, summary } = await createNote(backend);
    const log = recorder(backend);
    const same1 = await backend.write(id, text, { expectedRev: summary.rev });
    same(same1.rev, summary.rev, "rev after writing identical text");
    same(log.events.length, 0, "events after identical write");
    // A backend may derive revs from the state (so returning to an earlier state gives that rev again); it must
    // never give two different states the same rev, and a change always gives a rev different from the one before.
    const states: { rev: string; state: string }[] = [];
    const observe = async (rev: string): Promise<void> => {
      const rec = await backend.read(id);
      same(rec.rev, rev, "read rev equals the returned rev");
      states.push({ rev, state: JSON.stringify([rec.text, rec.group, rec.trashedAt !== null]) });
    };
    await observe(summary.rev);
    const w = await backend.write(id, noteText(id, "x\n"), { expectedRev: same1.rev });
    await observe(w.rev);
    await observe((await backend.move(id, "g")).rev);
    await observe((await backend.trash(id)).rev);
    await observe((await backend.restore(id)).rev);
    const shown = states.map((s) => s.rev).join(", ");
    for (let i = 1; i < states.length; i++) {
      check(
        states[i]!.rev !== states[i - 1]!.rev,
        `consecutive revs differ at step ${i} (${shown})`,
      );
    }
    for (let i = 0; i < states.length; i++) {
      for (let j = i + 1; j < states.length; j++) {
        if (states[i]!.rev === states[j]!.rev) {
          same(states[j]!.state, states[i]!.state, `equal revs ${i} and ${j} mean equal state`);
        }
      }
    }
    log.stop();
  },
);

test(
  "concurrency",
  "move, trash, restore and purge check expectedRev when given",
  async ({ backend }) => {
    const { id, summary } = await createNote(backend);
    const w = await backend.write(id, noteText(id, "x\n"), { expectedRev: summary.rev });
    await rejects(backend.move(id, "g", { expectedRev: summary.rev }), "conflict", "move stale");
    await rejects(backend.trash(id, { expectedRev: summary.rev }), "conflict", "trash stale");
    const t = await backend.trash(id, { expectedRev: w.rev });
    await rejects(backend.restore(id, { expectedRev: w.rev }), "conflict", "restore stale");
    await rejects(backend.purge(id, { expectedRev: w.rev }), "conflict", "purge stale");
    await backend.purge(id, { expectedRev: t.rev });
    await rejects(backend.read(id), "not-found", "read after purge");
  },
);

// ---- trash (never an implicit delete)

test(
  "trash",
  "trash keeps the note readable and restore brings it back unchanged",
  async ({ backend }) => {
    const { id, text } = await createNote(backend, "keep me\r\n", "work/meetings");
    const trashed = await backend.trash(id);
    check(typeof trashed.trashedAt === "number", "trashedAt is set");
    sameJson(
      (await backend.list()).map((s) => s.id),
      [],
      "list() without the trashed note",
    );
    sameJson(
      (await backend.list({ in: "trash" })).map((s) => s.id),
      [id.toUpperCase()],
      "trash list",
    );
    const inTrash = await backend.read(id);
    sameText(inTrash.text, text, "text in the trash");
    same(inTrash.group, "work/meetings", "group kept in the trash");
    const restored = await backend.restore(id);
    same(restored.trashedAt, null, "trashedAt after restore");
    same(restored.group, "work/meetings", "group after restore");
    sameText((await backend.read(id)).text, text, "text after restore");
    sameJson(await backend.list({ in: "trash" }), [], "trash after restore");
  },
);

test("trash", "nothing removes a note that is not in the trash", async ({ backend }) => {
  const { id, text } = await createNote(backend);
  await rejects(backend.purge(id), "not-trashed", "purge of an active note");
  await rejects(backend.restore(id), "not-trashed", "restore of an active note");
  sameText((await backend.read(id)).text, text, "note intact");
});

test("trash", "purge permanently removes only a trashed note", async ({ backend }) => {
  const a = await createNote(backend, "a\n");
  const b = await createNote(backend, "b\n");
  await backend.trash(a.id);
  await backend.trash(b.id);
  await backend.purge(a.id);
  await rejects(backend.read(a.id), "not-found", "read purged");
  sameJson(
    (await backend.list({ in: "trash" })).map((s) => s.id),
    [b.id.toUpperCase()],
    "trash after purge",
  );
  sameText((await backend.read(b.id)).text, b.text, "other trashed note kept");
  await backend.create(a.text); // a purged id may be used again
});

test("trash", "a note in the trash cannot be written or moved", async ({ backend }) => {
  const { id, text } = await createNote(backend);
  const t = await backend.trash(id);
  await rejects(backend.write(id, noteText(id, "x\n"), { expectedRev: t.rev }), "trashed", "write");
  await rejects(backend.move(id, "g"), "trashed", "move");
  await rejects(backend.trash(id), "trashed", "trash twice");
  sameText((await backend.read(id)).text, text, "text unchanged");
});

test("trash", "restore re-creates a group that was deleted meanwhile", async ({ backend }) => {
  const { id } = await createNote(backend, "x\n", "projects/old");
  await backend.trash(id);
  await backend.deleteGroup("projects/old");
  await backend.deleteGroup("projects");
  sameJson(await backend.listGroups(), [], "groups after delete");
  const r = await backend.restore(id);
  same(r.group, "projects/old", "group after restore");
  sameJson(await backend.listGroups(), ["projects", "projects/old"], "groups after restore");
});

test("trash", "many notes survive trash and restore", async ({ backend }) => {
  const notes = [];
  for (let i = 0; i < 50; i++)
    notes.push(await createNote(backend, `note ${i}\n`, i % 2 ? "odd" : ""));
  for (const n of notes) await backend.trash(n.id);
  same((await backend.list({ in: "trash" })).length, 50, "trash size");
  for (const n of notes) await backend.restore(n.id);
  same((await backend.list()).length, 50, "list size after restore");
  for (const n of notes) sameText((await backend.read(n.id)).text, n.text, "text after round trip");
});

// ---- groups (folders)

test(
  "groups",
  "creating a note in a group creates the folder and its ancestors",
  async ({ backend }) => {
    const { summary } = await createNote(backend, "x\n", "업무/회의록");
    same(summary.group, "업무/회의록", "summary.group");
    sameJson(await backend.listGroups(), ["업무", "업무/회의록"], "listGroups()");
  },
);

test("groups", "createGroup is idempotent and keeps empty groups", async ({ backend }) => {
  await backend.createGroup("b/c");
  await backend.createGroup("a");
  await backend.createGroup("b/c");
  sameJson(await backend.listGroups(), ["a", "b", "b/c"], "listGroups()");
});

test("groups", "invalid group paths are rejected", async ({ backend }) => {
  const bad = [
    "",
    "/a",
    "a/",
    "a//b",
    "..",
    "a/../b",
    ".hidden",
    "a/.git",
    "attachments",
    "Attachments/x",
    "a\\b",
    "a:b",
    " a",
    "a ",
    "a.",
    "CON",
    "nul.txt",
    "x\u0000y",
  ];
  for (const path of bad) {
    await rejects(backend.createGroup(path), "invalid-input", `createGroup(${show(path)})`);
  }
  await rejects(createNote(backend, "x\n", "a//b"), "invalid-input", "create in invalid group");
  sameJson(await backend.list(), [], "no note stored");
  sameJson(await backend.listGroups(), [], "no group created");
  await backend.createGroup("a/attachments"); // reserved only at the vault root
});

test(
  "groups",
  "group names are unique ignoring case and Unicode normalization",
  async ({ backend }) => {
    await backend.createGroup("Work");
    await rejects(backend.createGroup("work"), "already-exists", "case variant");
    await rejects(createNote(backend, "x\n", "WORK/sub"), "already-exists", "note in case variant");
    await backend.createGroup("메모");
    await rejects(backend.createGroup("메모".normalize("NFD")), "already-exists", "NFD variant");
    sameJson(await backend.listGroups(), ["Work", "메모"], "listGroups()");
  },
);

test("groups", "move changes only the group", async ({ backend }) => {
  const { id, text } = await createNote(backend, "x\r\n");
  const moved = await backend.move(id, "a/b");
  same(moved.group, "a/b", "group");
  same(moved.id, id.toUpperCase(), "id");
  sameText((await backend.read(id)).text, text, "text");
  const back = await backend.move(id, "");
  same(back.group, "", "moved to the root");
  sameJson(await backend.listGroups(), ["a", "a/b"], "the old folder stays");
});

test(
  "groups",
  "renameGroup moves notes and subgroups; trashed notes keep their group",
  async ({ backend }) => {
    const a = await createNote(backend, "a\n", "old");
    const b = await createNote(backend, "b\n", "old/sub");
    const t = await createNote(backend, "t\n", "old");
    await backend.trash(t.id);
    await backend.renameGroup("old", "new/place");
    sameJson(await backend.listGroups(), ["new", "new/place", "new/place/sub"], "groups");
    same((await backend.read(a.id)).group, "new/place", "note a");
    same((await backend.read(b.id)).group, "new/place/sub", "note b");
    same((await backend.read(t.id)).group, "old", "trashed note keeps its group");
    sameText((await backend.read(a.id)).text, a.text, "text a unchanged");
    await backend.renameGroup("new", "New"); // case-only rename
    sameJson(await backend.listGroups(), ["New", "New/place", "New/place/sub"], "case-only rename");
  },
);

test(
  "groups",
  "renameGroup rejects missing sources, collisions and moving into itself",
  async ({ backend }) => {
    await backend.createGroup("a/b");
    await backend.createGroup("c");
    await rejects(backend.renameGroup("x", "y"), "not-found", "missing source");
    await rejects(backend.renameGroup("a", "c"), "already-exists", "existing target");
    await rejects(
      backend.renameGroup("a", "C"),
      "already-exists",
      "case variant of existing target",
    );
    await rejects(backend.renameGroup("a", "a/b/z"), "invalid-input", "into itself");
    await rejects(backend.renameGroup("a", ".a"), "invalid-input", "invalid target");
    sameJson(await backend.listGroups(), ["a", "a/b", "c"], "groups unchanged");
  },
);

test("groups", "deleteGroup removes only empty groups and never notes", async ({ backend }) => {
  const n = await createNote(backend, "x\n", "g/sub");
  await rejects(backend.deleteGroup("g"), "not-empty", "group with a subgroup");
  await rejects(backend.deleteGroup("g/sub"), "not-empty", "group with a note");
  await rejects(backend.deleteGroup("missing"), "not-found", "missing group");
  await backend.trash(n.id);
  await backend.deleteGroup("g/sub"); // a trashed note does not keep a group alive
  await backend.deleteGroup("g");
  sameJson(await backend.listGroups(), [], "groups");
  sameText((await backend.read(n.id)).text, n.text, "trashed note kept");
});

test(
  "groups",
  "renameGroup moves a group under another parent or to the root",
  async ({ backend }) => {
    const n = await createNote(backend, "x\n", "a/b/c");
    await backend.renameGroup("a/b", "b");
    sameJson(await backend.listGroups(), ["a", "b", "b/c"], "groups after moving to the root");
    same((await backend.read(n.id)).group, "b/c", "note group after moving to the root");
    await backend.renameGroup("b", "x/y/b");
    sameJson(
      await backend.listGroups(),
      ["a", "x", "x/y", "x/y/b", "x/y/b/c"],
      "groups after moving under a new parent",
    );
    same((await backend.read(n.id)).group, "x/y/b/c", "note group after moving under a parent");
    sameText((await backend.read(n.id)).text, n.text, "text unchanged");
  },
);

test(
  "groups",
  "renameGroup changes only notes inside the group and reports them",
  async ({ backend }) => {
    const inside = await createNote(backend, "in\n", "old");
    const sibling = await createNote(backend, "sibling\n", "older"); // shares a name prefix only
    const root = await createNote(backend, "root\n");
    const log = recorder(backend);
    await backend.renameGroup("old", "new");
    const moved = await backend.read(inside.id);
    check(moved.rev !== inside.summary.rev, "moved note gets a new rev");
    same((await backend.read(sibling.id)).group, "older", "sibling group");
    same((await backend.read(sibling.id)).rev, sibling.summary.rev, "sibling rev");
    same((await backend.read(root.id)).rev, root.summary.rev, "root note rev");
    const first = log.events[0];
    check(
      first?.kind === "group" &&
        first.change === "renamed" &&
        first.path === "new" &&
        first.from === "old",
      `first event is the rename, got ${show(first)}`,
    );
    sameJson(
      noteEvents(log.events),
      [`moved:${inside.id.toUpperCase()}:${moved.rev}:local`],
      "note events",
    );
    log.stop();
  },
);

test("groups", "summaries carry the style and organization keys", async ({ backend }) => {
  const id = newId();
  const text = noteText(
    id,
    "Body\n",
    "topics: [Home, 업무]\ncolor: teal\nshape: circle\ncode: python\npinned: true\narchived: true\n",
  );
  await backend.create(text, { group: "g" });
  const [s] = await backend.list();
  check(s !== undefined, "one summary listed");
  sameJson(s.metadata.topics, ["Home", "업무"], "metadata.topics");
  same(s.metadata.color, "teal", "metadata.color");
  same(s.metadata.shape, "circle", "metadata.shape");
  same(s.metadata.code, "python", "metadata.code");
  same(s.metadata.pinned, true, "metadata.pinned");
  same(s.metadata.archived, true, "metadata.archived");
  same(s.group, "g", "group is not frontmatter");
  sameText((await backend.read(id)).text, text, "text");
});

// ---- trashGroup

test(
  "groups",
  "trashGroup trashes every note of the group and its subgroups, then removes the folders",
  async ({ backend }) => {
    const a = await createNote(backend, "a\n", "g");
    const b = await createNote(backend, "b\r\n", "g/sub/deep");
    await backend.createGroup("g/empty");
    const prefix = await createNote(backend, "prefix\n", "gx");
    const root = await createNote(backend, "root\n");
    if (backend.capabilities.blobs) await backend.putBlob(a.id, "a.bin", new Uint8Array([1, 2]));

    const r = await backend.trashGroup("g");
    const want = [a.id, b.id].map((x) => x.toUpperCase()).sort();
    sameJson(r.notes.map((n) => n.id).sort(), want, "trashed notes");
    check(r.trashedAt !== null, "trashedAt is set");
    for (const n of r.notes) same(n.trashedAt, r.trashedAt, `shared trashedAt of ${n.id}`);
    sameJson(r.groups, ["g/sub/deep", "g/sub", "g/empty", "g"], "removed groups");
    sameJson(await backend.listGroups(), ["gx"], "groups left");
    sameJson(
      (await backend.list()).map((n) => n.id).sort(),
      [prefix.id, root.id].map((x) => x.toUpperCase()).sort(),
      "notes left",
    );
    sameJson(
      (await backend.list({ in: "trash" })).map((n) => n.id).sort(),
      want,
      "notes in the trash",
    );
    const ra = await backend.read(a.id);
    sameText(ra.text, a.text, "text a");
    same(ra.group, "g", "group a kept");
    const rb = await backend.read(b.id);
    sameText(rb.text, b.text, "text b");
    same(rb.group, "g/sub/deep", "group b kept");
    if (backend.capabilities.blobs) {
      same((await backend.getBlob(a.id, "a.bin")).byteLength, 2, "attachment kept");
    }
  },
);

test(
  "groups",
  "restore after trashGroup brings a note back into its re-created folder",
  async ({ backend }) => {
    const n = await createNote(backend, "x\n", "g/sub");
    await backend.trashGroup("g");
    const r = await backend.restore(n.id);
    same(r.group, "g/sub", "group after restore");
    same(r.trashedAt, null, "trashedAt after restore");
    sameJson(await backend.listGroups(), ["g", "g/sub"], "folders re-created");
    sameText((await backend.read(n.id)).text, n.text, "text");
  },
);

test(
  "groups",
  "trashGroup leaves notes that are already in the trash as they were",
  async ({ backend }) => {
    const n = await createNote(backend, "x\n", "g");
    const t = await backend.trash(n.id);
    const r = await backend.trashGroup("g");
    sameJson(r.notes, [], "nothing trashed");
    same(r.trashedAt, null, "trashedAt");
    sameJson(r.groups, ["g"], "group removed");
    const after = await backend.read(n.id);
    same(after.trashedAt, t.trashedAt, "trashedAt unchanged");
    same(after.rev, t.rev, "rev unchanged");
  },
);

test(
  "groups",
  "trashGroup rejects the root, invalid paths and unknown groups without changes",
  async ({ backend }) => {
    const n = await createNote(backend, "x\n", "Work");
    await rejects(backend.trashGroup(""), "invalid-input", "vault root");
    await rejects(backend.trashGroup(".x"), "invalid-input", "invalid path");
    await rejects(backend.trashGroup("missing"), "not-found", "missing group");
    await rejects(backend.trashGroup("work"), "not-found", "spelling differs from the stored one");
    sameJson(await backend.listGroups(), ["Work"], "groups unchanged");
    same((await backend.read(n.id)).trashedAt, null, "note not trashed");
    same((await backend.read(n.id)).rev, n.summary.rev, "rev unchanged");
  },
);

test(
  "groups",
  "trashGroup reports trashed notes, then deleted groups, before it resolves",
  async ({ backend }) => {
    await createNote(backend, "a\n", "g");
    await createNote(backend, "b\n", "g/s");
    const log = recorder(backend);
    const r = await backend.trashGroup("g");
    const kinds = log.events.map((e) => e.kind);
    sameJson(kinds, ["note", "note", "group", "group"], "event kinds in order");
    sameJson(
      noteEvents(log.events).sort(),
      r.notes.map((n) => `trashed:${n.id}:${n.rev}:local`).sort(),
      "note events",
    );
    sameJson(
      log.events.flatMap((e) => (e.kind === "group" ? [`${e.change}:${e.path}`] : [])),
      ["deleted:g/s", "deleted:g"],
      "group events",
    );
    log.stop();
  },
);

test("groups", "trashGroup is seen by another instance and survives reopening", async (ctx) => {
  const { backend } = ctx;
  const n = await createNote(backend, "x\n", "g");
  const peer = await ctx.peer();
  const log = peer ? recorder(peer) : null;
  await backend.trashGroup("g");
  if (peer && log && peer.capabilities.externalChanges) {
    await waitFor(
      () =>
        log.events.some(
          (e) =>
            e.kind === "group" &&
            e.change === "deleted" &&
            e.path === "g" &&
            e.origin === "external",
        ),
      "external group deleted event",
    );
  }
  log?.stop();
  const again = await ctx.reopen(backend);
  if (!again) return;
  sameJson(await again.listGroups(), [], "groups after reopen");
  const r = await again.read(n.id);
  check(r.trashedAt !== null, "note still in the trash after reopen");
  same(r.group, "g", "group kept after reopen");
  sameText(r.text, n.text, "text after reopen");
});

// ---- attachments

test(
  "attachments",
  "attachments are stored byte for byte and returned as copies",
  async ({ backend }) => {
    const { id } = await createNote(backend);
    if (!backend.capabilities.blobs) {
      await rejects(backend.putBlob(id, "a.bin", new Uint8Array(1)), "unsupported", "putBlob");
      await rejects(backend.getBlob(id, "a.bin"), "unsupported", "getBlob");
      await rejects(backend.listBlobs(id), "unsupported", "listBlobs");
      await rejects(backend.trashBlob(id, "a.bin"), "unsupported", "trashBlob");
      await rejects(backend.restoreBlob(id, "a.bin"), "unsupported", "restoreBlob");
      return;
    }
    const all = new Uint8Array(256).map((_, i) => i);
    const input = all.slice();
    const info = await backend.putBlob(id, "사진 1.png", input, { type: "image/png" });
    same(info.size, 256, "info.size");
    same(info.type, "image/png", "info.type");
    input[0] = 99; // must not change the stored copy
    const out = await backend.getBlob(id, "사진 1.png");
    check(bytesEqual(out, all), "bytes read back equal bytes written");
    out[1] = 99; // must not change the stored copy
    check(bytesEqual(await backend.getBlob(id, "사진 1.png"), all), "stored bytes not aliased");
    await backend.putBlob(id, "empty", new Uint8Array(0));
    same((await backend.getBlob(id, "empty")).byteLength, 0, "empty attachment");
    sameJson(
      (await backend.listBlobs(id)).map((b) => [b.name, b.size]),
      [
        ["empty", 0],
        ["사진 1.png", 256],
      ],
      "listBlobs()",
    );
    // A photo-sized file (several MB, every byte value, an odd length) comes back unchanged and is listed.
    const photo = new Uint8Array(5 * 1024 * 1024 + 1).map((_, i) => (i * 131 + (i >> 8)) & 255);
    same(
      (await backend.putBlob(id, "photo.png", photo, { type: "image/png" })).size,
      photo.length,
      "large size",
    );
    check(bytesEqual(await backend.getBlob(id, "photo.png"), photo), "large attachment bytes");
    check(
      (await backend.listBlobs(id)).some((b) => b.name === "photo.png" && b.size === photo.length),
      "large attachment is listed",
    );
  },
);

test(
  "attachments",
  "putBlob replaces by name; names are unique ignoring case",
  async ({ backend }) => {
    if (!backend.capabilities.blobs) return;
    const { id } = await createNote(backend);
    await backend.putBlob(id, "a.txt", new Uint8Array([1]));
    await backend.putBlob(id, "a.txt", new Uint8Array([2, 3]));
    check(bytesEqual(await backend.getBlob(id, "a.txt"), new Uint8Array([2, 3])), "replaced bytes");
    await rejects(
      backend.putBlob(id, "A.TXT", new Uint8Array([4])),
      "already-exists",
      "case variant",
    );
    await rejects(backend.getBlob(id, "missing"), "not-found", "missing attachment");
    for (const name of ["", "a/b", "..", ".hidden", "con.txt", "a\\b"]) {
      await rejects(
        backend.putBlob(id, name, new Uint8Array(1)),
        "invalid-input",
        `name ${show(name)}`,
      );
    }
  },
);

test(
  "attachments",
  "attachments follow their note through trash; purge removes them",
  async ({ backend }) => {
    if (!backend.capabilities.blobs) return;
    const { id } = await createNote(backend);
    await rejects(backend.putBlob(newId(), "x", new Uint8Array(1)), "not-found", "unknown note");
    await backend.putBlob(id, "x", new Uint8Array([7]));
    await backend.trash(id);
    check(bytesEqual(await backend.getBlob(id, "x"), new Uint8Array([7])), "readable in the trash");
    await rejects(backend.putBlob(id, "y", new Uint8Array(1)), "trashed", "put on a trashed note");
    await backend.restore(id);
    check(bytesEqual(await backend.getBlob(id, "x"), new Uint8Array([7])), "kept after restore");
    await backend.trash(id);
    await backend.purge(id);
    await rejects(backend.getBlob(id, "x"), "not-found", "gone after purge");
  },
);

test(
  "attachments",
  "trashBlob hides one attachment, keeps its bytes and restoreBlob brings it back",
  async ({ backend }) => {
    if (!backend.capabilities.blobs) return;
    const { id } = await createNote(backend);
    await backend.putBlob(id, "a.txt", new Uint8Array([1, 2]), { type: "text/plain" });
    await backend.putBlob(id, "b.txt", new Uint8Array([3]));
    const log = recorder(backend);
    const t = await backend.trashBlob(id, "a.txt");
    check(typeof t.trashedAt === "number", "trashedAt set");
    sameJson(
      (await backend.listBlobs(id)).map((b) => b.name),
      ["b.txt"],
      "listed without trashed",
    );
    const all = await backend.listBlobs(id, { includeTrashed: true });
    sameJson(
      all.map((b) => [b.name, b.trashedAt === null]),
      [
        ["a.txt", false],
        ["b.txt", true],
      ],
      "includeTrashed",
    );
    check(bytesEqual(await backend.getBlob(id, "a.txt"), new Uint8Array([1, 2])), "bytes kept");
    same((await backend.trashBlob(id, "a.txt")).trashedAt, t.trashedAt, "second trash is a no-op");
    same(log.events.filter((e) => e.kind === "blob").length, 1, "one event");
    await rejects(backend.trashBlob(id, "missing"), "not-found", "missing attachment");
    await rejects(backend.trashBlob(newId(), "a.txt"), "not-found", "unknown note");
    const r = await backend.restoreBlob(id, "a.txt");
    same(r.trashedAt, null, "restored");
    same(r.type, "text/plain", "type kept");
    sameJson(
      (await backend.listBlobs(id)).map((b) => b.name),
      ["a.txt", "b.txt"],
      "listed again",
    );
    same((await backend.restoreBlob(id, "a.txt")).trashedAt, null, "restore of one in use");
    sameJson(
      log.events.flatMap((e) => (e.kind === "blob" ? [e.change] : [])),
      ["trashed", "restored"],
      "event order",
    );
    // A new put of the same name replaces a trashed one and puts it back in use.
    await backend.trashBlob(id, "b.txt");
    await backend.putBlob(id, "b.txt", new Uint8Array([9]));
    sameJson(
      (await backend.listBlobs(id)).map((b) => b.name),
      ["a.txt", "b.txt"],
      "put revives",
    );
    await backend.trashBlob(id, "b.txt");
    await backend.trash(id);
    // Files of a note in the trash can still be deleted and restored (nothing is ever removed).
    await backend.restoreBlob(id, "b.txt");
    await backend.trashBlob(id, "a.txt");
    sameJson(
      (await backend.listBlobs(id)).map((b) => b.name),
      ["b.txt"],
      "listed on a trashed note",
    );
    await backend.trashBlob(id, "b.txt");
    check(bytesEqual(await backend.getBlob(id, "b.txt"), new Uint8Array([9])), "still readable");
    await backend.purge(id);
    await rejects(backend.getBlob(id, "b.txt"), "not-found", "gone after purge");
    log.stop();
  },
);

test(
  "attachments",
  "listAllBlobs lists every note's attachments in one call (when offered)",
  async ({ backend }) => {
    if (!backend.capabilities.blobs || !backend.listAllBlobs) return;
    const a = await createNote(backend);
    const b = await createNote(backend);
    const none = await createNote(backend);
    await backend.putBlob(a.id, "z.txt", new Uint8Array([1]), { type: "text/plain" });
    await backend.putBlob(a.id, "a.txt", new Uint8Array([1, 2]));
    await backend.putBlob(b.id, "b.bin", new Uint8Array([3]));
    await backend.trashBlob(a.id, "z.txt");
    await backend.trash(b.id);
    const mine = new Set([a.id, b.id, none.id]);
    const ours = async (includeTrashed?: boolean): Promise<string[]> =>
      (await backend.listAllBlobs?.(includeTrashed === undefined ? {} : { includeTrashed }))
        ?.filter((r) => mine.has(r.noteId))
        .map((r) => `${r.noteId}/${r.name}/${String(r.trashedAt !== null)}`) ?? [];
    const key = (id: string, n: string, t: boolean): string => `${id}/${n}/${String(t)}`;
    sameJson(
      await ours(),
      [key(a.id, "a.txt", false), key(b.id, "b.bin", false)].sort(),
      "in use only, notes in the trash included",
    );
    sameJson(
      await ours(true),
      [key(a.id, "a.txt", false), key(a.id, "z.txt", true), key(b.id, "b.bin", false)].sort(),
      "includeTrashed",
    );
    const row = (await backend.listAllBlobs({})).find(
      (r) => r.noteId === a.id && r.name === "z.txt",
    );
    same(row?.size, undefined, "a trashed attachment stays out without includeTrashed");
    const full = (await backend.listAllBlobs({ includeTrashed: true })).find(
      (r) => r.noteId === a.id && r.name === "z.txt",
    );
    same(full?.type, "text/plain", "row type");
    same(full?.size, 1, "row size");
  },
);

// ---- events

test("events", "mutations emit events in order before they resolve", async ({ backend }) => {
  const log = recorder(backend);
  const id = newId();
  const c = await backend.create(noteText(id), { group: "g" });
  sameJson(
    log.events.map((e) => (e.kind === "group" ? `group:${e.change}:${e.path}` : e.kind)),
    ["group:created:g", "note"],
    "events after create",
  );
  const w = await backend.write(id, noteText(id, "x\n"), { expectedRev: c.rev });
  const m = await backend.move(id, "");
  const t = await backend.trash(id);
  const r = await backend.restore(id);
  await backend.trash(id);
  const before = log.events.length;
  await backend.purge(id);
  same(log.events.length, before + 1, "purge emits one event");
  const U = id.toUpperCase();
  const all = noteEvents(log.events);
  same(all[0], `created:${U}:${c.rev}:local`, "created");
  same(all[1], `updated:${U}:${w.rev}:local`, "updated");
  same(all[2], `moved:${U}:${m.rev}:local`, "moved");
  same(all[3], `trashed:${U}:${t.rev}:local`, "trashed");
  same(all[4], `restored:${U}:${r.rev}:local`, "restored");
  same(all[6], `purged:${U}:null:local`, "purged");
  log.stop();
});

test("events", "failed and no-op mutations emit nothing", async ({ backend }) => {
  const { id, text, summary } = await createNote(backend);
  await backend.createGroup("g");
  const log = recorder(backend);
  await backend.write(id, text, { expectedRev: summary.rev });
  await backend.move(id, "");
  await backend.createGroup("g");
  await rejects(backend.write(id, "x", { expectedRev: "stale" }), "conflict", "stale write");
  await rejects(backend.purge(id), "not-trashed", "purge active");
  await rejects(backend.create(text), "already-exists", "duplicate create");
  sameJson(log.events, [], "events");
  log.stop();
});

test("events", "group and attachment changes emit events", async ({ backend }) => {
  const { id } = await createNote(backend);
  const log = recorder(backend);
  await backend.createGroup("a");
  await backend.renameGroup("a", "b");
  await backend.deleteGroup("b");
  sameJson(
    log.events.map((e) =>
      e.kind === "group" ? [e.change, e.path, e.from ?? null, e.origin] : e.kind,
    ),
    [
      ["created", "a", null, "local"],
      ["renamed", "b", "a", "local"],
      ["deleted", "b", null, "local"],
    ],
    "group events",
  );
  if (backend.capabilities.blobs) {
    log.events.length = 0;
    await backend.putBlob(id, "f.bin", new Uint8Array(1));
    const e = log.events[0];
    check(
      e?.kind === "blob" && (e.change as string) === "put" && e.name === "f.bin",
      "blob put event",
    );
    same(e.noteId, id.toUpperCase(), "blob event noteId");
  }
  log.stop();
});

test(
  "events",
  "unsubscribe stops events; a throwing listener breaks nothing",
  async ({ backend }) => {
    const log = recorder(backend);
    const stopBad = backend.watch(() => {
      throw new Error("listener failure");
    });
    const { id, text } = await createNote(backend);
    same(log.events.length, 1, "events seen by a good listener next to a throwing one");
    sameText((await backend.read(id)).text, text, "note stored");
    log.stop();
    stopBad();
    await createNote(backend);
    same(log.events.length, 1, "no events after unsubscribe");
  },
);

// ---- several instances over the same data

test("instances", "another instance's changes arrive as external events", async (ctx) => {
  const peer = await ctx.peer();
  if (!peer) {
    check(!ctx.backend.capabilities.externalChanges, "externalChanges needs a harness peer");
    return;
  }
  const { backend } = ctx;
  const { id, summary } = await createNote(backend);
  const log = recorder(backend);
  const w = await peer.write(id, noteText(id, "from peer\n"), { expectedRev: summary.rev });
  if (backend.capabilities.externalChanges) {
    await waitFor(
      () => noteEvents(log.events).includes(`updated:${id.toUpperCase()}:${w.rev}:external`),
      "external updated event",
    );
  }
  sameText(
    (await backend.read(id)).text,
    noteText(id, "from peer\n"),
    "text seen by the first instance",
  );
  await rejects(
    backend.write(id, noteText(id, "stale\n"), { expectedRev: summary.rev }),
    "conflict",
    "stale write after a peer write",
  );
  log.stop();
});

// ---- persistence

test("persistence", "notes, groups, trash and attachments survive reopening", async (ctx) => {
  const { backend } = ctx;
  const created: { id: string; text: string; rev: string }[] = [];
  for (const sample of SAMPLES) {
    const id = newId();
    const text = sample.text(id);
    created.push({ id, text, rev: (await backend.create(text, { group: "keep" })).rev });
  }
  await backend.createGroup("empty/child");
  const trashed = await createNote(backend, "in trash\n");
  await backend.trash(trashed.id);
  const blobs = backend.capabilities.blobs;
  if (blobs) await backend.putBlob(created[0]!.id, "b.bin", new Uint8Array([0, 255, 1]));

  const again = await ctx.reopen(backend);
  if (!again) {
    check(!backend.capabilities.persistent, "persistent backends need a harness reopen");
    return;
  }
  for (const n of created) {
    const rec = await again.read(n.id);
    sameText(rec.text, n.text, "text after reopen");
    same(rec.rev, n.rev, "rev after reopen");
    same(rec.group, "keep", "group after reopen");
  }
  sameJson(await again.listGroups(), ["empty", "empty/child", "keep"], "groups after reopen");
  sameJson(
    (await again.list({ in: "trash" })).map((s) => s.id),
    [trashed.id.toUpperCase()],
    "trash",
  );
  if (blobs) {
    check(
      bytesEqual(await again.getBlob(created[0]!.id, "b.bin"), new Uint8Array([0, 255, 1])),
      "attachment after reopen",
    );
  }
});

// ---- vault files (`.postapad/`)

const LABELS = "labels.json" as const;

/** Vault file texts every backend must store byte for byte; content is never validated. */
const VAULT_TEXTS: readonly (readonly [string, string])[] = [
  [
    "canonical JSON",
    '{\n  "version": 1,\n  "labels": [\n    { "name": "중요", "color": "red" }\n  ]\n}\n',
  ],
  [
    "CRLF, BOM, unknown members",
    '\uFEFF{\r\n  "x-future": {"a": [1, 2]},\r\n  "version": 1, "labels": []\r\n}\r\n',
  ],
  ["no final newline, NFD name", `{"version":1,"labels":[{"name":"${"확인".normalize("NFD")}"}]}`],
  ["invalid JSON", '{"version": 1, "labels": [\n'],
  ["empty", ""],
];

test(
  "vault files",
  "a missing vault file is not-found; unsupported without the capability",
  async ({ backend }) => {
    if (!backend.capabilities.vaultFiles) {
      await rejects(backend.readVaultFile(LABELS), "unsupported", "readVaultFile");
      await rejects(
        backend.writeVaultFile(LABELS, "{}", { expectedRev: null }),
        "unsupported",
        "writeVaultFile",
      );
      return;
    }
    await rejects(backend.readVaultFile(LABELS), "not-found", "readVaultFile before any write");
  },
);

test("vault files", "vault files are stored byte for byte", async ({ backend }) => {
  if (!backend.capabilities.vaultFiles) return;
  let rev: string | null = null;
  for (const [name, text] of VAULT_TEXTS) {
    const w = await backend.writeVaultFile(LABELS, text, { expectedRev: rev });
    same(w.name, LABELS, `${name}: name`);
    same(w.size, utf8Length(text), `${name}: size (UTF-8 bytes)`);
    same(w.readOnly, null, `${name}: readOnly`);
    const r = await backend.readVaultFile(LABELS);
    sameText(r.text, text, `${name}: readVaultFile().text`);
    same(r.rev, w.rev, `${name}: rev`);
    check(w.rev !== rev, `${name}: rev changes on every write`);
    rev = w.rev;
  }
});

test("vault files", "only allowlisted names are accepted", async ({ backend }) => {
  if (!backend.capabilities.vaultFiles) return;
  for (const name of [
    "",
    "Labels.json",
    "LABELS.JSON",
    ".postapad/labels.json",
    "../labels.json",
    "settings.json",
    "labels.json/x",
  ]) {
    await rejects(
      backend.readVaultFile(name as typeof LABELS),
      "invalid-input",
      `readVaultFile(${show(name)})`,
    );
    await rejects(
      backend.writeVaultFile(name as typeof LABELS, "{}", { expectedRev: null }),
      "invalid-input",
      `writeVaultFile(${show(name)})`,
    );
  }
  await rejects(
    backend.writeVaultFile(LABELS, "bad \uD800 surrogate", { expectedRev: null }),
    "invalid-input",
    "lone surrogate",
  );
  await rejects(
    backend.writeVaultFile(LABELS, "{}", {} as { expectedRev: null }),
    "invalid-input",
    "missing expectedRev",
  );
  await rejects(backend.readVaultFile(LABELS), "not-found", "nothing stored");
});

test("vault files", "writes need the current rev; null means create", async ({ backend }) => {
  if (!backend.capabilities.vaultFiles) return;
  const e1 = await rejects(
    backend.writeVaultFile(LABELS, "a", { expectedRev: "1" }),
    "conflict",
    "rev for a missing file",
  );
  same(e1.currentRev, null, "currentRev of a missing file");
  const a = await backend.writeVaultFile(LABELS, "a", { expectedRev: null });
  const e2 = await rejects(
    backend.writeVaultFile(LABELS, "b", { expectedRev: null }),
    "conflict",
    "create over an existing file",
  );
  same(e2.currentRev, a.rev, "currentRev after a create conflict");
  const b = await backend.writeVaultFile(LABELS, "b", { expectedRev: a.rev });
  const e3 = await rejects(
    backend.writeVaultFile(LABELS, "c", { expectedRev: a.rev }),
    "conflict",
    "stale rev",
  );
  same(e3.currentRev, b.rev, "currentRev after a stale write");
  sameText((await backend.readVaultFile(LABELS)).text, "b", "text after the conflicts");
  const results = await Promise.allSettled([
    backend.writeVaultFile(LABELS, "x", { expectedRev: b.rev }),
    backend.writeVaultFile(LABELS, "y", { expectedRev: b.rev }),
  ]);
  same(
    results.filter((r) => r.status === "fulfilled").length,
    1,
    "concurrent writers that succeed",
  );
});

test(
  "vault files",
  "rewriting the same text is a no-op; events are emitted before resolve",
  async ({ backend }) => {
    if (!backend.capabilities.vaultFiles) return;
    const log = recorder(backend);
    const a = await backend.writeVaultFile(LABELS, "{}\n", { expectedRev: null });
    sameJson(
      log.events,
      [{ kind: "vault-file", change: "written", name: LABELS, rev: a.rev, origin: "local" }],
      "events after a write",
    );
    const again = await backend.writeVaultFile(LABELS, "{}\n", { expectedRev: a.rev });
    same(again.rev, a.rev, "rev after a no-op write");
    same(log.events.length, 1, "a no-op write emits nothing");
    await rejects(
      backend.writeVaultFile(LABELS, "x", { expectedRev: "stale" }),
      "conflict",
      "stale",
    );
    same(log.events.length, 1, "a failed write emits nothing");
    log.stop();
  },
);

test("vault files", "skill files: list, byte-exact text, trash", async ({ backend }) => {
  if (!backend.capabilities.vaultFiles) return;
  sameJson(await backend.listVaultFiles("skills"), [], "no folder yet");
  await rejects(
    backend.readVaultFile("skills/con.md"),
    "invalid-input",
    "a Windows device name is not a valid skill file",
  );
  const text = "---\r\npostapad-skill: 1\r\n---\r\n한글";
  const b = await backend.writeVaultFile("skills/b-skill.md", "b", { expectedRev: null });
  const a = await backend.writeVaultFile("skills/a-skill.md", text, { expectedRev: null });
  const listed = await backend.listVaultFiles("skills");
  sameJson(
    listed.map((r) => [r.name, r.text]),
    [
      ["skills/a-skill.md", text],
      ["skills/b-skill.md", "b"],
    ],
    "listed in name order, exact text",
  );
  await rejects(
    backend.trashVaultFile("skills/a-skill.md", { expectedRev: b.rev }),
    "conflict",
    "stale rev",
  );
  await rejects(
    backend.trashVaultFile(LABELS, { expectedRev: a.rev }),
    "invalid-input",
    "labels.json cannot be trashed",
  );
  await backend.trashVaultFile("skills/a-skill.md", { expectedRev: a.rev });
  await rejects(backend.readVaultFile("skills/a-skill.md"), "not-found", "after trash");
  same((await backend.listVaultFiles("skills")).length, 1, "one left");
  const removed = await backend.listVaultFiles("skills-removed");
  sameJson(
    removed.map((r) => [r.name, r.text]),
    [["skills/a-skill.md", text]],
    "the trashed file is listed as removed, exact text",
  );
  await rejects(
    backend.trashVaultFile("skills/a-skill.md", { expectedRev: a.rev }),
    "not-found",
    "trash twice",
  );
});

test("vault files", "vault files are not notes or groups", async ({ backend }) => {
  if (!backend.capabilities.vaultFiles) return;
  await backend.writeVaultFile(LABELS, noteText(newId()), { expectedRev: null });
  sameJson(await backend.list(), [], "list()");
  sameJson(await backend.list({ in: "trash" }), [], "trash");
  sameJson(await backend.listGroups(), [], "listGroups()");
  const { id, text } = await createNote(backend);
  sameText((await backend.read(id)).text, text, "a note next to a vault file");
});

test("vault files", "a closed backend rejects vault file calls", async ({ backend }) => {
  await backend.close();
  await rejects(backend.readVaultFile(LABELS), "unavailable", "readVaultFile after close");
  await rejects(
    backend.writeVaultFile(LABELS, "{}", { expectedRev: null }),
    "unavailable",
    "writeVaultFile after close",
  );
});

test(
  "vault files",
  "another instance's vault file writes arrive as external events",
  async (ctx) => {
    if (!ctx.backend.capabilities.vaultFiles) return;
    const peer = await ctx.peer();
    if (!peer) return;
    const { backend } = ctx;
    const a = await backend.writeVaultFile(LABELS, "one", { expectedRev: null });
    const log = recorder(backend);
    const b = await peer.writeVaultFile(LABELS, "two", { expectedRev: a.rev });
    if (backend.capabilities.externalChanges) {
      await waitFor(
        () =>
          log.events.some(
            (e) => e.kind === "vault-file" && e.rev === b.rev && e.origin === "external",
          ),
        "external vault-file event",
      );
    }
    sameText((await backend.readVaultFile(LABELS)).text, "two", "text seen by the first instance");
    await rejects(
      backend.writeVaultFile(LABELS, "stale", { expectedRev: a.rev }),
      "conflict",
      "stale write after a peer write",
    );
    log.stop();
  },
);

test("vault files", "vault files survive reopening", async (ctx) => {
  const { backend } = ctx;
  if (!backend.capabilities.vaultFiles) return;
  const text = VAULT_TEXTS[1]![1];
  const w = await backend.writeVaultFile(LABELS, text, { expectedRev: null });
  const again = await ctx.reopen(backend);
  if (!again) return;
  const r = await again.readVaultFile(LABELS);
  sameText(r.text, text, "text after reopen");
  same(r.rev, w.rev, "rev after reopen");
});

// ---- revisions (capability `revisions`)

/** A small policy for the cap cases (time-based thinning is covered by the planner's unit tests). */
const CAP3 = { keepAllDays: 7, dailyDays: 90, cap: 3 } as const;

function revisionEvents(events: readonly StorageEvent[]): string[] {
  return events.flatMap((e) =>
    e.kind === "revision" ? [`${e.change}:${e.noteId}:${e.revisionIds.join(",")}:${e.origin}`] : [],
  );
}

test("revisions", "revision calls are unsupported without the capability", async ({ backend }) => {
  if (backend.capabilities.revisions) return;
  const { id } = await createNote(backend);
  await rejects(backend.listRevisions(id), "unsupported", "listRevisions");
  await rejects(backend.readRevision(id, "1"), "unsupported", "readRevision");
  await rejects(backend.saveRevision(id), "unsupported", "saveRevision");
  await rejects(
    backend.restoreRevision(id, "1", { expectedRev: "1" }),
    "unsupported",
    "restoreRevision",
  );
});

test(
  "revisions",
  "a note starts without revisions; unknown notes are not-found",
  async ({ backend }) => {
    if (!backend.capabilities.revisions) return;
    const { id } = await createNote(backend);
    sameJson(await backend.listRevisions(id), { revisions: [], pruned: [] }, "new note");
    await rejects(backend.listRevisions(newId()), "not-found", "listRevisions of a missing note");
    await rejects(backend.saveRevision(newId()), "not-found", "saveRevision of a missing note");
    await rejects(backend.listRevisions("nope"), "invalid-input", "malformed note id");
    await rejects(backend.readRevision(id, "1"), "not-found", "readRevision without revisions");
    await rejects(backend.readRevision(id, ""), "invalid-input", "empty revision id");
  },
);

test("revisions", "saveRevision copies the stored text byte for byte", async ({ backend }) => {
  if (!backend.capabilities.revisions) return;
  for (const sample of SAMPLES) {
    const id = newId();
    const text = sample.text(id);
    const summary = await backend.create(text);
    const r = await backend.saveRevision(id);
    check(r.created, `${sample.name}: created`);
    same(r.revision.noteId, summary.id, `${sample.name}: noteId`);
    same(r.revision.noteRev, summary.rev, `${sample.name}: noteRev`);
    same(r.revision.size, utf8Length(text), `${sample.name}: size`);
    same(r.revision.reason, "auto", `${sample.name}: default reason`);
    same(r.revision.restoredFrom, null, `${sample.name}: restoredFrom`);
    const rec = await backend.readRevision(id, r.revision.id);
    sameText(rec.text, text, `${sample.name}: readRevision().text`);
    same(
      (await backend.read(id)).rev,
      summary.rev,
      `${sample.name}: a snapshot does not change the note`,
    );
  }
});

test("revisions", "a revision can be taken before an AI change", async ({ backend }) => {
  if (!backend.capabilities.revisions) return;
  const { id } = await createNote(backend);
  const r = await backend.saveRevision(id, { reason: "before-ai" });
  same(r.revision.reason, "before-ai", "before-ai reason");
  same((await backend.listRevisions(id)).revisions[0]?.reason, "before-ai", "listed reason");
});

test("revisions", "an unchanged text makes no new revision", async ({ backend }) => {
  if (!backend.capabilities.revisions) return;
  const { id } = await createNote(backend);
  const first = await backend.saveRevision(id, { reason: "manual" });
  same(first.revision.reason, "manual", "manual reason");
  const log = recorder(backend);
  const again = await backend.saveRevision(id);
  same(again.created, false, "created for an unchanged text");
  same(again.revision.id, first.revision.id, "the newest revision is returned");
  sameJson(log.events, [], "no events for an unchanged text");
  same((await backend.listRevisions(id)).revisions.length, 1, "revision count");
  log.stop();
  await rejects(
    backend.saveRevision(id, { reason: "restore" as "auto" }),
    "invalid-input",
    "reason other than auto/manual",
  );
});

test("revisions", "revisions are listed newest first and keep each text", async ({ backend }) => {
  if (!backend.capabilities.revisions) return;
  const { id, summary } = await createNote(backend, "one\n");
  const texts: string[] = [];
  const ids: string[] = [];
  let rev = summary.rev;
  for (const body of ["one\n", "two\r\n", "셋\n", ""]) {
    const text = noteText(id, body);
    rev = (await backend.write(id, text, { expectedRev: rev })).rev;
    const log = recorder(backend);
    const r = await backend.saveRevision(id);
    sameJson(
      revisionEvents(log.events),
      [`saved:${id}:${r.revision.id}:local`],
      "event delivered before saveRevision resolves",
    );
    log.stop();
    check(!ids.includes(r.revision.id), "revision ids are unique");
    texts.push(text);
    ids.push(r.revision.id);
  }
  const listed = await backend.listRevisions(id);
  sameJson(
    listed.revisions.map((r) => r.id),
    [...ids].reverse(),
    "newest first",
  );
  for (let i = 0; i < ids.length; i++) {
    sameText((await backend.readRevision(id, ids[i]!)).text, texts[i]!, `revision ${i}`);
  }
  sameJson(
    (await backend.list()).map((s) => s.id),
    [id.toUpperCase()],
    "revisions are not notes",
  );
});

test("revisions", "trash keeps revisions; purge removes them", async ({ backend }) => {
  if (!backend.capabilities.revisions) return;
  const { id } = await createNote(backend);
  const r = await backend.saveRevision(id);
  const t = await backend.trash(id);
  same((await backend.listRevisions(id)).revisions.length, 1, "revisions of a trashed note");
  sameText(
    (await backend.readRevision(id, r.revision.id)).text,
    (await backend.read(id)).text,
    "a trashed note's revision is readable",
  );
  await rejects(backend.saveRevision(id), "trashed", "saveRevision of a trashed note");
  await rejects(
    backend.restoreRevision(id, r.revision.id, { expectedRev: t.rev }),
    "trashed",
    "restoreRevision of a trashed note",
  );
  const back = await backend.restore(id);
  same((await backend.listRevisions(id)).revisions.length, 1, "revisions after restore from trash");
  await backend.trash(id, { expectedRev: back.rev });
  await backend.purge(id);
  await rejects(backend.listRevisions(id), "not-found", "revisions after purge");
});

test(
  "revisions",
  "restoreRevision writes the old text as new revisions and never overwrites history",
  async ({ backend }) => {
    if (!backend.capabilities.revisions) return;
    const { id, text: v1, summary } = await createNote(backend, "version one\r\n");
    const r1 = await backend.saveRevision(id);
    const v2 = noteText(id, "version two\n");
    const s2 = await backend.write(id, v2, { expectedRev: summary.rev });

    await rejects(
      backend.restoreRevision(id, r1.revision.id, { expectedRev: summary.rev }),
      "conflict",
      "stale expectedRev",
    );
    await rejects(
      backend.restoreRevision(id, r1.revision.id, {} as { expectedRev: string }),
      "invalid-input",
      "missing expectedRev",
    );
    await rejects(
      backend.restoreRevision(id, "999999999", { expectedRev: s2.rev }),
      "not-found",
      "unknown revision",
    );
    sameText((await backend.read(id)).text, v2, "nothing changed after failed restores");
    same(
      (await backend.listRevisions(id)).revisions.length,
      1,
      "no revisions from failed restores",
    );

    const log = recorder(backend);
    const res = await backend.restoreRevision(id, r1.revision.id, { expectedRev: s2.rev });
    log.stop();
    same(res.changed, true, "changed");
    check(res.before !== null && res.restored !== null, "before and restored revisions");
    same(res.before.reason, "before-restore", "before reason");
    same(res.before.noteRev, s2.rev, "before noteRev");
    same(res.restored.reason, "restore", "restored reason");
    same(res.restored.restoredFrom, r1.revision.id, "restoredFrom");
    same(res.restored.noteRev, res.summary.rev, "restored noteRev = new note rev");
    check(res.summary.rev !== s2.rev, "the note has a new rev");
    const now = await backend.read(id);
    sameText(now.text, v1, "the note has the old text exactly");
    same(now.rev, res.summary.rev, "summary rev");
    sameText((await backend.readRevision(id, res.before.id)).text, v2, "replaced text kept");
    sameText((await backend.readRevision(id, res.restored.id)).text, v1, "restored text kept");
    sameText((await backend.readRevision(id, r1.revision.id)).text, v1, "old revision unchanged");
    sameJson(
      (await backend.listRevisions(id)).revisions.map((r) => r.id),
      [res.restored.id, res.before.id, r1.revision.id],
      "history after restore",
    );
    sameJson(
      [...revisionEvents(log.events), ...noteEvents(log.events)],
      [
        `saved:${id}:${res.before.id}:local`,
        `saved:${id}:${res.restored.id}:local`,
        `updated:${id}:${res.summary.rev}:local`,
      ],
      "events",
    );
    const order = log.events.map((e) => e.kind);
    sameJson(order, ["revision", "note", "revision"], "event order");

    // The replaced text already being the newest revision: no duplicate before-restore revision.
    const again = await backend.restoreRevision(id, res.before.id, { expectedRev: now.rev });
    same(again.before?.id, res.restored.id, "the newest revision stands for the replaced text");
    same((await backend.listRevisions(id)).revisions.length, 4, "one new revision");
    // Restoring the text the note already has changes nothing.
    const current = await backend.read(id);
    const log2 = recorder(backend);
    const same2 = await backend.restoreRevision(id, res.before.id, { expectedRev: current.rev });
    log2.stop();
    same(same2.changed, false, "restoring the current text");
    same(same2.summary.rev, current.rev, "rev unchanged");
    sameJson(log2.events, [], "no events");
  },
);

test(
  "revisions",
  "an invalid retention policy is rejected before anything is saved",
  async ({ backend }) => {
    if (!backend.capabilities.revisions) return;
    const { id, summary } = await createNote(backend, "0\n");
    const rev = (await backend.write(id, noteText(id, "1\n"), { expectedRev: summary.rev })).rev;
    const before = (await backend.listRevisions(id)).revisions.length;
    const bad: unknown[] = [
      { keepAllDays: -1, dailyDays: 90, cap: 3 },
      { keepAllDays: 7, dailyDays: 1.5, cap: 3 },
      { keepAllDays: 7, dailyDays: 90, cap: "3" },
      { keepAllDays: 7, dailyDays: 90, cap: 4_294_967_296 },
      { keepAllDays: 7, dailyDays: 90 },
      { keepAllDays: 7, dailyDays: 90, cap: 3, extra: 1 },
      [],
    ];
    for (const retention of bad) {
      await rejects(
        backend.saveRevision(id, { retention } as never),
        "invalid-input",
        `saveRevision with ${show(JSON.stringify(retention))}`,
      );
    }
    await rejects(
      backend.restoreRevision(id, "r", { expectedRev: rev, retention: bad[0] } as never),
      "invalid-input",
      "restoreRevision with a bad policy",
    );
    same(
      (await backend.listRevisions(id)).revisions.length,
      before,
      "a rejected call saves nothing",
    );
  },
);

test("revisions", "retention caps revisions and reports every removal", async ({ backend }) => {
  if (!backend.capabilities.revisions) return;
  const { id, summary } = await createNote(backend, "0\n");
  let rev = summary.rev;
  const manual = await backend.saveRevision(id, { reason: "manual" });
  const autos: string[] = [];
  for (let i = 1; i <= 4; i++) {
    rev = (await backend.write(id, noteText(id, `${i}\n`), { expectedRev: rev })).rev;
    const log = recorder(backend);
    const r = await backend.saveRevision(id, { retention: CAP3 });
    log.stop();
    autos.push(r.revision.id);
    const removed = r.pruned.map((p) => p.id);
    if (i <= 2) sameJson(removed, [], `save ${i}: nothing over the cap`);
    else {
      sameJson(removed, [autos[i - 3]!], `save ${i}: the oldest auto revision goes first`);
      sameJson(
        revisionEvents(log.events),
        [`saved:${id}:${r.revision.id}:local`, `pruned:${id}:${removed.join(",")}:local`],
        `save ${i}: events`,
      );
    }
  }
  const h = await backend.listRevisions(id);
  sameJson(
    h.revisions.map((r) => r.id),
    [autos[3], autos[2], manual.revision.id],
    "kept: the manual revision and the two newest auto ones",
  );
  same(h.pruned.length, 2, "two pruning records");
  same(h.pruned[0]!.count, 1, "count of the newest record");
  check(h.pruned[0]!.size > 0, "size of the pruned revisions");
  await rejects(backend.readRevision(id, autos[0]!), "not-found", "a pruned revision");
  // Without a policy nothing is pruned.
  rev = (await backend.write(id, noteText(id, "5\n"), { expectedRev: rev })).rev;
  same((await backend.saveRevision(id)).pruned.length, 0, "no policy, no pruning");
  same((await backend.listRevisions(id)).revisions.length, 4, "count without a policy");
});

test("revisions", "a closed backend rejects revision calls", async ({ backend }) => {
  const { id } = await createNote(backend);
  await backend.close();
  await rejects(backend.listRevisions(id), "unavailable", "listRevisions after close");
  await rejects(backend.saveRevision(id), "unavailable", "saveRevision after close");
});

test("revisions", "another instance's revisions arrive as external events", async (ctx) => {
  if (!ctx.backend.capabilities.revisions) return;
  const peer = await ctx.peer();
  if (!peer) return;
  const { backend } = ctx;
  const { id } = await createNote(backend);
  const log = recorder(backend);
  const r = await peer.saveRevision(id);
  if (backend.capabilities.externalChanges) {
    await waitFor(
      () =>
        log.events.some(
          (e) =>
            e.kind === "revision" &&
            e.change === "saved" &&
            e.revisionIds.includes(r.revision.id) &&
            e.origin === "external",
        ),
      "external revision event",
    );
  }
  same(
    (await backend.listRevisions(id)).revisions[0]?.id,
    r.revision.id,
    "seen by the first instance",
  );
  log.stop();
});

test("revisions", "revisions survive reopening", async (ctx) => {
  const { backend } = ctx;
  if (!backend.capabilities.revisions) return;
  const id = newId();
  const text = SAMPLES[1]!.text(id);
  const s = await backend.create(text);
  const r = await backend.saveRevision(id, { reason: "manual" });
  await backend.write(id, noteText(id, "later\n"), { expectedRev: s.rev });
  const again = await ctx.reopen(backend);
  if (!again) return;
  const h = await again.listRevisions(id);
  sameJson(h.revisions, [r.revision], "revisions after reopen");
  sameText((await again.readRevision(id, r.revision.id)).text, text, "text after reopen");
  const next = await again.saveRevision(id);
  check(next.revision.id !== r.revision.id, "a new revision after reopen gets a new id");
});

/** Revision authors in a fixed key order (backends may order object keys differently). */
function authorsOf(info: RevisionInfo | null | undefined): unknown {
  const list = info?.authors;
  return list === undefined
    ? "absent"
    : list.map((a) => ({ kind: a.kind, deviceId: a.deviceId, name: a.name }));
}

const AUTHORS: readonly RevisionAuthor[] = [
  { kind: "device", deviceId: "01JFD3Q8ZK7W2N5V9XGMRT4B6C", name: "김민지" },
  { kind: "external", deviceId: null, name: "" },
  { kind: "server", deviceId: "srv-1", name: "Team server 🛰" },
];

test("revisions", "revision authors are kept as given; none given means absent", async (ctx) => {
  const { backend } = ctx;
  if (!backend.capabilities.revisions) return;
  const { id, summary } = await createNote(backend, "0\n");
  const plain = await backend.saveRevision(id);
  same(authorsOf(plain.revision), "absent", "no authors given");
  let rev = (await backend.write(id, noteText(id, "1\n"), { expectedRev: summary.rev })).rev;
  const empty = await backend.saveRevision(id, { authors: [] });
  same(authorsOf(empty.revision), "absent", "an empty list records nothing");
  rev = (await backend.write(id, noteText(id, "2\n"), { expectedRev: rev })).rev;
  const r = await backend.saveRevision(id, { reason: "manual", authors: AUTHORS });
  sameJson(authorsOf(r.revision), AUTHORS, "authors of the new revision");
  sameJson(authorsOf(await backend.readRevision(id, r.revision.id)), AUTHORS, "readRevision");
  const listed = (await backend.listRevisions(id)).revisions;
  sameJson(
    listed.map((x) => authorsOf(x)),
    [AUTHORS, "absent", "absent"],
    "listRevisions",
  );
  // Nothing new to save: the newest revision is returned unchanged.
  const again = await backend.saveRevision(id, { authors: [AUTHORS[2]!] });
  same(again.created, false, "unchanged text");
  sameJson(authorsOf(again.revision), AUTHORS, "an existing revision keeps its authors");

  // A restore records the authors on both revisions it creates.
  rev = (await backend.write(id, noteText(id, "3\n"), { expectedRev: rev })).rev;
  const by = [AUTHORS[0]!];
  const res = await backend.restoreRevision(id, plain.revision.id, {
    expectedRev: rev,
    authors: by,
  });
  sameJson(authorsOf(res.before), by, "before-restore authors");
  sameJson(authorsOf(res.restored), by, "restore authors");

  const reopened = await ctx.reopen(backend);
  if (reopened) {
    sameJson(
      (await reopened.listRevisions(id)).revisions.map((x) => authorsOf(x)),
      [by, by, AUTHORS, "absent", "absent"],
      "authors after reopen",
    );
  }
});

test("revisions", "invalid revision authors are rejected before anything is saved", async (ctx) => {
  const { backend } = ctx;
  if (!backend.capabilities.revisions) return;
  const { id, summary } = await createNote(backend, "0\n");
  const r1 = await backend.saveRevision(id);
  const rev = (await backend.write(id, noteText(id, "1\n"), { expectedRev: summary.rev })).rev;
  const device = { kind: "device", deviceId: "d", name: "n" };
  const bad: unknown[] = [
    "me",
    {},
    [null],
    [{ ...device, kind: "robot" }],
    [{ ...device, deviceId: "" }],
    [{ ...device, deviceId: 5 }],
    [{ ...device, deviceId: "d".repeat(129) }],
    [{ ...device, name: null }],
    [{ ...device, name: "가".repeat(86) }],
    [{ kind: "device", deviceId: "d" }],
    [{ ...device, extra: 1 }],
    Array.from({ length: 65 }, () => device),
  ];
  for (const authors of bad) {
    await rejects(
      backend.saveRevision(id, { authors } as never),
      "invalid-input",
      `saveRevision with authors ${show(JSON.stringify(authors))}`,
    );
  }
  await rejects(
    backend.restoreRevision(id, r1.revision.id, { expectedRev: rev, authors: bad[3] } as never),
    "invalid-input",
    "restoreRevision with bad authors",
  );
  same((await backend.read(id)).rev, rev, "a rejected restore changes nothing");
  same((await backend.listRevisions(id)).revisions.length, 1, "a rejected call saves nothing");
  // The limits themselves are accepted.
  const edge = await backend.saveRevision(id, {
    authors: Array.from({ length: 64 }, (_, i) => ({
      kind: "device" as const,
      deviceId: "d".repeat(127) + String(i % 10),
      name: "가".repeat(85),
    })),
  });
  same(edge.revision.authors?.length, 64, "64 authors at the size limits");
});

// ---- history ledger (capability `ledger`, docs/LEDGER.md)

/** `kind noteId revId` of every ledger line after `from` (`revId` `-` for genesis and purge). */
async function ledgerKinds(backend: StorageBackend, from = 0): Promise<string[]> {
  const { text } = await backend.readLedger!();
  check(text === "" || text.endsWith("\n"), "the ledger ends with LF");
  return text
    .split("\n")
    .slice(0, -1)
    .slice(from)
    .map((line) => {
      const e = parseLedgerLine(line);
      if (typeof e === "string") fail(`unreadable ledger line ${show(line)} (${e})`);
      return `${e.kind} ${e.noteId} ${e.revId ?? "-"}`;
    });
}

async function ledgerLength(backend: StorageBackend): Promise<number> {
  return (await backend.readLedger!()).text.split("\n").length - 1;
}

/** Verifies the backend's ledger against its revisions and notes; it must be intact with no problems. */
async function verifiedOk(backend: StorageBackend, what: string): Promise<void> {
  const report = await verifyBackendLedger(backend);
  check(report !== null, `${what}: a ledger to verify`);
  if (!report.ok) fail(`${what}: ledger report not ok: ${JSON.stringify(report)}`);
}

const hasLedger = (backend: StorageBackend): boolean =>
  backend.capabilities.ledger === true && backend.capabilities.revisions;

test("ledger", "the capability comes with its calls", async ({ backend }) => {
  if (backend.capabilities.ledger !== true) return;
  check(backend.capabilities.revisions, "ledger needs revisions");
  check(typeof backend.ledgerStatus === "function", "ledgerStatus");
  check(typeof backend.setLedgerEnabled === "function", "setLedgerEnabled");
  check(typeof backend.readLedger === "function", "readLedger");
});

test(
  "ledger",
  "off by default: no ledger, revision changes append nothing",
  async ({ backend }) => {
    if (!hasLedger(backend)) return;
    sameJson(
      await backend.ledgerStatus!(),
      { enabled: false, ledgerId: null, head: null, headAt: null },
      "status of a new vault",
    );
    const { id } = await createNote(backend);
    await backend.saveRevision(id);
    await rejects(backend.readLedger!(), "not-found", "readLedger without a ledger");
    same((await backend.ledgerStatus!()).ledgerId, null, "still no ledger");
  },
);

test(
  "ledger",
  "turning on writes genesis and backfills existing revisions",
  async ({ backend }) => {
    if (!hasLedger(backend)) return;
    const a = await createNote(backend, "a1\n");
    const b = await createNote(backend, "b1\n");
    const a1 = await backend.saveRevision(a.id);
    const b1 = await backend.saveRevision(b.id);
    await backend.write(a.id, noteText(a.id, "a2\n"), { expectedRev: a.summary.rev });
    const a2 = await backend.saveRevision(a.id);
    const status = await backend.setLedgerEnabled!(true);
    check(status.enabled, "enabled");
    check(isUlid(status.ledgerId) && status.ledgerId === status.ledgerId.toUpperCase(), "ULID id");
    const [first, second] = [a.id, b.id].map((x) => x.toUpperCase()).sort();
    const revsOf = (note: string): string[] =>
      note === a.id.toUpperCase() ? [a1.revision.id, a2.revision.id] : [b1.revision.id];
    sameJson(
      await ledgerKinds(backend),
      [
        `genesis ${status.ledgerId} -`,
        ...revsOf(first!).map((r) => `backfill ${first} ${r}`),
        ...revsOf(second!).map((r) => `backfill ${second} ${r}`),
      ],
      "genesis, then backfill in note id order, oldest revision first",
    );
    same(status.head?.seq, 3, "head seq");
    sameJson(await backend.setLedgerEnabled!(true), status, "turning on again is a no-op");
    await verifiedOk(backend, "after backfill");
  },
);

test("ledger", "save, restore, retention and purge append their lines", async ({ backend }) => {
  if (!hasLedger(backend)) return;
  const { id, summary } = await createNote(backend, "0\n");
  const note = summary.id;
  await backend.setLedgerEnabled!(true);
  const base = await ledgerLength(backend);
  same(base, 1, "a vault without revisions: only genesis");

  const s0 = await backend.saveRevision(id, { reason: "manual" });
  same((await backend.saveRevision(id)).created, false, "unchanged");
  sameJson(await ledgerKinds(backend, base), [`save ${note} ${s0.revision.id}`], "one save");

  let rev = summary.rev;
  const autos: string[] = [];
  const pruned: string[] = [];
  for (let i = 1; i <= 4; i++) {
    rev = (await backend.write(id, noteText(id, `${i}\n`), { expectedRev: rev })).rev;
    const r = await backend.saveRevision(id, { retention: CAP3 });
    autos.push(r.revision.id);
    pruned.push(...r.pruned.map((p) => p.id));
  }
  check(pruned.length > 0, "the cap pruned something");
  const kinds = await ledgerKinds(backend, base + 1);
  same(kinds.filter((k) => k.startsWith("save ")).length, 4, "four saves");
  sameJson(
    kinds.filter((k) => k.startsWith("prune ")),
    pruned.map((p) => `prune ${note} ${p}`),
    "one prune per removed revision",
  );

  const before = await ledgerLength(backend);
  const r = await backend.restoreRevision(id, s0.revision.id, { expectedRev: rev });
  check(r.changed && r.restored !== null && r.before !== null, "restored");
  // The note's text equalled its newest revision: no before-restore revision, so no line for one.
  sameJson(
    await ledgerKinds(backend, before),
    [`restore ${note} ${r.restored.id}`],
    "restore of a snapshotted text",
  );
  const mid = await ledgerLength(backend);
  const w = await backend.write(id, noteText(id, "unsaved\n"), { expectedRev: r.summary.rev });
  const r2 = await backend.restoreRevision(id, autos[3]!, { expectedRev: w.rev });
  check(r2.before !== null && r2.restored !== null, "restored again");
  sameJson(
    await ledgerKinds(backend, mid),
    [`before-restore ${note} ${r2.before.id}`, `restore ${note} ${r2.restored.id}`],
    "restore over unsaved text",
  );
  await verifiedOk(backend, "after save and restore");

  const t = await backend.trash(id);
  const end = await ledgerLength(backend);
  same(end, mid + 2, "trash appends nothing");
  await backend.purge(id, { expectedRev: t.rev });
  sameJson(await ledgerKinds(backend, end), [`purge ${note} -`], "purge");
  await verifiedOk(backend, "after purge");
});

test("ledger", "every line records the hash of the revision text", async ({ backend }) => {
  if (!hasLedger(backend)) return;
  await backend.setLedgerEnabled!(true);
  for (const sample of SAMPLES.slice(0, 7)) {
    const id = newId();
    const text = sample.text(id);
    await backend.create(text);
    await backend.saveRevision(id);
    const { text: ledger } = await backend.readLedger!();
    const e = parseLedgerLine(ledger.split("\n").at(-2)!);
    check(typeof e !== "string", `${sample.name}: readable line`);
    same(e.contentSha256, contentHash(text), `${sample.name}: content hash`);
  }
  await verifiedOk(backend, "samples");
});

test(
  "ledger",
  "off stops appending; on again catches up what changed meanwhile",
  async ({ backend }) => {
    if (!hasLedger(backend)) return;
    const a = await createNote(backend, "a\n");
    const b = await createNote(backend, "b\n");
    await backend.saveRevision(a.id);
    const b1 = await backend.saveRevision(b.id);
    const on = await backend.setLedgerEnabled!(true);
    const off = await backend.setLedgerEnabled!(false);
    same(off.enabled, false, "off");
    same(off.ledgerId, on.ledgerId, "the ledger is kept");
    sameJson(off.head, on.head, "nothing appended by turning off");
    await backend.write(a.id, noteText(a.id, "a2\n"), { expectedRev: a.summary.rev });
    const a2 = await backend.saveRevision(a.id);
    const t = await backend.trash(b.id);
    await backend.purge(b.id, { expectedRev: t.rev });
    sameJson((await backend.ledgerStatus!()).head, on.head, "nothing appended while off");
    const again = await backend.setLedgerEnabled!(true);
    same(again.ledgerId, on.ledgerId, "the same ledger continues");
    const kinds = await ledgerKinds(backend, on.head!.seq + 1);
    const A = a.summary.id;
    const B = b.summary.id;
    const expected = [`backfill ${A} ${a2.revision.id}`];
    const purgeLine = `purge ${B} -`;
    sameJson(
      kinds,
      A < B ? [...expected, purgeLine] : [purgeLine, ...expected],
      "backfill of the new revision and purge of the gone note, in note order",
    );
    check(!kinds.includes(`backfill ${B} ${b1.revision.id}`), "no duplicate");
    await verifiedOk(backend, "after catching up");
  },
);

test("ledger", "the ledger survives reopening and is shared with a peer", async (ctx) => {
  const { backend } = ctx;
  if (!hasLedger(backend)) return;
  const { id } = await createNote(backend);
  const on = await backend.setLedgerEnabled!(true);
  await backend.saveRevision(id);
  const peer = await ctx.peer();
  if (peer) {
    const status = await peer.ledgerStatus!();
    same(status.enabled, true, "peer sees it on");
    same(status.ledgerId, on.ledgerId, "peer sees the same ledger");
    same(status.head?.seq, 1, "peer sees the appended line");
  }
  const text = (await backend.readLedger!()).text;
  const again = await ctx.reopen(backend);
  if (!again) return;
  sameText((await again.readLedger!()).text, text, "ledger after reopen");
  same((await again.ledgerStatus!()).enabled, true, "still on after reopen");
  await verifiedOk(again, "after reopen");
});

// ---------------------------------------------------------------------------
// Runners

/** All cases, in a stable order. */
export function storageConformanceCases(): readonly ConformanceCase[] {
  return cases;
}

async function runCase(harness: ConformanceHarness, c: ConformanceCase): Promise<void> {
  const opened: StorageBackend[] = [];
  const backend = await harness.create();
  opened.push(backend);
  const ctx: CaseContext = {
    backend,
    async peer() {
      if (!harness.peer) return null;
      const p = await harness.peer(backend);
      opened.push(p);
      return p;
    },
    async reopen(b) {
      if (!harness.reopen) return null;
      const r = await harness.reopen(b);
      opened.push(r);
      return r;
    },
  };
  try {
    await c.run(ctx);
  } finally {
    for (const b of opened) await b.close();
    if (harness.dispose) await harness.dispose(opened);
  }
}

/** Registers every case with a test runner, grouped under `describe(name)`. */
export function defineStorageConformance(
  name: string,
  harness: ConformanceHarness,
  api: ConformanceTestApi,
): void {
  api.describe(name, () => {
    const groups = [...new Set(cases.map((c) => c.group))];
    for (const group of groups) {
      api.describe(group, () => {
        for (const c of cases.filter((x) => x.group === group)) {
          if (c.pending) api.todo?.(c.name);
          else api.it(c.name, () => runCase(harness, c));
        }
      });
    }
  });
}

/** Runs every case without a test runner; never throws. */
export async function runStorageConformance(
  harness: ConformanceHarness,
): Promise<ConformanceResult[]> {
  const results: ConformanceResult[] = [];
  for (const c of cases) {
    const name = `${c.group} > ${c.name}`;
    if (c.pending) {
      results.push({ name, ok: true, pending: true });
      continue;
    }
    try {
      await runCase(harness, c);
      results.push({ name, ok: true });
    } catch (error) {
      results.push({ name, ok: false, error });
    }
  }
  return results;
}
