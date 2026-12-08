// Runs the shared storage conformance suite against IdbBackend inside a real browser
// (IndexedDB, OPFS and BroadcastChannel are not available in Node). The suite and the
// backend are bundled into one script that the page loads from its own origin.
import { build } from "vite";
import { fileURLToPath } from "node:url";
import type { BrowserContext, Page } from "@playwright/test";
import { PARSER_VERSION, groupKey, nameKey, textFacts, ulid } from "@postapad/core";
import { storageConformanceCases } from "@postapad/core/storage/conformance";
import { expect, test } from "./fixtures";

const entry = fileURLToPath(new URL("./support/conformance-entry.ts", import.meta.url));

async function bundle(): Promise<string> {
  const out = await build({
    configFile: false,
    logLevel: "silent",
    build: {
      write: false,
      minify: false,
      lib: { entry, formats: ["iife"], name: "PostapadConformance", fileName: "c" },
    },
  });
  const outputs = (Array.isArray(out) ? out : [out]).flatMap((o) =>
    "output" in o ? o.output : [],
  );
  const chunk = outputs.find((o) => o.type === "chunk");
  if (!chunk || chunk.type !== "chunk") throw new Error("conformance bundle missing");
  return chunk.code;
}

const cases = storageConformanceCases();

test.describe.configure({ mode: "serial" });

let context: BrowserContext;
let page: Page;
const pageProblems: string[] = [];

test.beforeAll(async ({ browser }) => {
  const code = await bundle();
  context = await browser.newContext();
  await context.route("**/__conformance.js", (route) =>
    route.fulfill({ contentType: "text/javascript", body: code }),
  );
  page = await context.newPage();
  page.on("console", (m) => {
    if (m.type() === "error") pageProblems.push(m.text());
  });
  page.on("pageerror", (e) => pageProblems.push(String(e)));
  await page.goto("/");
  await page.addScriptTag({ url: "/__conformance.js" });
});

test.afterAll(async () => {
  await context.close();
});

for (const mode of ["auto", "idb"] as const) {
  test.describe(`IdbBackend conformance (attachments: ${mode})`, () => {
    for (const c of cases) {
      // Pending cases specify a contract whose implementation has not landed yet.
      (c.pending ? test.fixme : test)(`${c.group} > ${c.name}`, async ({ browserName }) => {
        // Playwright's WebKit on Windows spends about 100 ms on every IndexedDB transaction (Chromium: about 1 ms),
        // so a case with a few hundred of them ("many notes survive trash and restore": ~200, 21-27 s unloaded)
        // runs close to the default 30 s timeout. The cases run one after another, so this is time, not a race.
        test.slow(browserName === "webkit", "about 100 ms per IndexedDB transaction");
        await page.evaluate(
          ([m, key]) => window.__conformance.run(m as "auto" | "idb", key as string),
          [mode, `${c.group} > ${c.name}`],
        );
      });
    }
  });
}

test("createMany: a failed chunk is retried note by note, and a full disk stops the rest", async () => {
  // Runs before the console check below: a chunk that fails mid-way must not leave unhandled rejections either.
  const note = (label: string) => `---
id: ${ulid()}
postapad: 1
---
${label}
`;
  const full = ["a", "b", "c", "d", "FULL", "e", "f", "g"].map(note);
  const quota = await page.evaluate(
    ([texts]) => window.__conformance.createManyWithFaults(texts!, 3, { FULL: "quota" }),
    [full],
  );
  // Chunk 1 is stored; chunk 2 fails, its first note still fits; at the full disk the rest is not tried.
  expect(quota.codes).toEqual([
    "ok",
    "ok",
    "ok",
    "ok",
    "quota-exceeded",
    "quota-exceeded",
    "quota-exceeded",
    "quota-exceeded",
  ]);
  expect(quota.stored).toEqual(full.slice(0, 4));

  const odd = ["a", "BAD", "b", "c"].map(note);
  const other = await page.evaluate(
    ([texts]) => window.__conformance.createManyWithFaults(texts!, 3, { BAD: "other" }),
    [odd],
  );
  // One note that cannot be stored costs only itself: its neighbours and the next chunk are stored.
  expect(other.codes).toEqual(["ok", "unavailable", "ok", "ok"]);
  expect(other.stored).toEqual([odd[0], odd[2], odd[3]]);
});

// WebKit can deliver the continuation of an awaited request after the request's event (seen while `window.open`
// runs): without a pending request the transaction would end between two steps of a body. The backend keeps it
// alive, so a body never finds it ended: the call runs once, in one transaction, with the same result; and a
// read-write body never has half of its writes committed.
const OPERATIONS = [
  "read",
  "readMany",
  "list",
  "listGroups",
  "getBlob",
  "listBlobs",
  "listRevisions",
  "readRevision",
  "readVaultFile",
  "create",
  "createMany",
  "write",
  "move",
  "trash",
  "restore",
  "purge",
  "saveRevision",
  "restoreRevision",
  "createGroup",
  "renameGroup",
  "deleteGroup",
  "trashGroup",
  "putBlob",
  "trashBlob",
  "writeVaultFile",
];

test("the late-continuation scenarios cover every storage call the page knows", async () => {
  expect(await page.evaluate(() => window.__conformance.operations())).toEqual(OPERATIONS);
});

for (const op of OPERATIONS) {
  test(`${op}: a continuation that arrives late changes nothing (one transaction, same result)`, async ({
    browserName,
  }) => {
    test.slow(browserName === "webkit", "about 100 ms per IndexedDB transaction");
    const outcome = await page.evaluate((name) => window.__conformance.lateContinuation(name), op);
    expect(outcome.mismatches).toEqual([]);
    expect(outcome.runs).toBeGreaterThan(0);
  });
}

test("every write of a read-write transaction is issued in the turn of its first write", async () => {
  // Checked for every read-write transaction of the cases above (conformance suite and scenarios).
  const order = await page.evaluate(() => window.__conformance.writeOrder());
  expect(order.late).toEqual([]);
  expect(order.transactions).toBeGreaterThan(100);
});

test("no console errors or page errors during the suite", () => {
  expect(pageProblems).toEqual([]);
});

test("attachments use OPFS where the browser supports it", async ({ browserName }) => {
  test.skip(browserName !== "chromium", "OPFS writable support differs per engine");
  expect(await page.evaluate(() => window.__conformance.usesOpfs())).toBe(true);
});

test("a version 1 database is upgraded to the current version without losing anything", async () => {
  // A version 1 database as the M1 app wrote it: one `notes` row per note with summary fields and text.
  const name = `postapad-conf-v1-${Date.now().toString(36)}`;
  const live = ulid();
  const trashed = ulid();
  const liveText = `---\r\nid: ${live}\r\npostapad: 1\r\n---\r\n# 장보기 목록\r\n우유\r\n`;
  const trashedText = `---\nid: ${trashed}\ntitle: Old plan\nx-keep: yes\npostapad: 1\n---\nbody\n`;
  const v1Row = (
    id: string,
    text: string,
    group: string,
    rev: string,
    trashedAt: number | null,
  ) => {
    const facts: Record<string, unknown> = { ...textFacts(text) };
    delete facts.title; // version 1 rows had no title
    return { ...facts, id, text, group, rev, modifiedAt: 1_700_000_000_000, trashedAt };
  };
  const rows = [
    v1Row(live, liveText, "업무/회의", "5", null),
    v1Row(trashed, trashedText, "old", "6", 1_700_000_500_000),
  ];
  const groups = ["업무", "업무/회의", "old"].map((path) => ({ key: groupKey(path), path }));
  const blobKey = nameKey("a.bin");
  await page.evaluate(
    async ({ name, rows, live, groups, blobKey }) => {
      const db = await new Promise<IDBDatabase>((res, rej) => {
        const r = indexedDB.open(name, 1);
        r.onupgradeneeded = () => {
          const d = r.result;
          d.createObjectStore("notes", { keyPath: "id" });
          d.createObjectStore("groups", { keyPath: "key" });
          d.createObjectStore("blobs", { keyPath: ["noteId", "key"] }).createIndex(
            "noteId",
            "noteId",
          );
          d.createObjectStore("meta", { keyPath: "k" });
        };
        r.onsuccess = () => res(r.result);
        r.onerror = () => rej(r.error);
      });
      const tx = db.transaction(["notes", "groups", "blobs", "meta"], "readwrite");
      for (const row of rows) tx.objectStore("notes").put(row);
      for (const g of groups) tx.objectStore("groups").put(g);
      tx.objectStore("blobs").put({
        noteId: live,
        key: blobKey,
        name: "a.bin",
        type: "",
        size: 3,
        modifiedAt: 1,
        file: null,
        data: new Uint8Array([0, 255, 1]).buffer,
      });
      tx.objectStore("meta").put({ k: "rev", n: 7 });
      tx.objectStore("meta").put({ k: "vault:labels.json", text: "{}\n", rev: "4", modifiedAt: 1 });
      await new Promise<void>((res, rej) => {
        tx.oncomplete = () => res();
        tx.onerror = () => rej(tx.error);
      });
      db.close();
    },
    { name, rows, live, groups, blobKey },
  );

  const seen = await page.evaluate(
    ([n, id]) => window.__conformance.inspect(n!, id!, "a.bin"),
    [name, live],
  );
  const byId = Object.fromEntries(seen.records.map((r) => [r!.id, r!]));
  expect(byId[live]!.text).toBe(liveText);
  expect(byId[trashed]!.text).toBe(trashedText);
  expect(seen.notes.map((s) => [s.id, s.rev, s.group, s.title, s.trashedAt])).toEqual([
    [live, "5", "업무/회의", "장보기 목록", null],
  ]);
  expect(seen.trash.map((s) => [s.id, s.rev, s.group, s.title, s.trashedAt])).toEqual([
    [trashed, "6", "old", "Old plan", 1_700_000_500_000],
  ]);
  expect(byId[trashed]!.metadata).toEqual(textFacts(trashedText).metadata);
  expect(seen.groups).toEqual(["old", "업무", "업무/회의"]);
  expect(seen.labels).toBe("{}\n");
  expect(seen.blob).toEqual([0, 255, 1]);
  expect(seen.writeRev).toBe("8"); // the rev counter carried over

  const schema = await page.evaluate(async (n) => {
    const db = await new Promise<IDBDatabase>((res, rej) => {
      const r = indexedDB.open(n);
      r.onsuccess = () => res(r.result);
      r.onerror = () => rej(r.error);
    });
    const out = { version: db.version, stores: Array.from(db.objectStoreNames).sort() };
    db.close();
    indexedDB.deleteDatabase(n);
    return out;
  }, name);
  expect(schema).toEqual({
    version: 4,
    stores: [
      "blobs",
      "groups",
      "ledger",
      "meta",
      "revisionTexts",
      "revisions",
      "summaries",
      "texts",
    ],
  });
});

test("summaries are derived again when the database's parser version differs", async () => {
  // A version 3 database as an app with an older parser wrote it: a stale title and no `parser` meta row.
  const name = `postapad-conf-parser-${Date.now().toString(36)}`;
  const id = ulid();
  const text = `---\nid: ${id}\npostapad: 1\n---\n# Fresh title\n`;
  const row = {
    ...textFacts(text),
    title: "Stale title",
    id,
    group: "",
    rev: "1",
    modifiedAt: 1,
    trashedAt: null,
  };
  await page.evaluate(
    async ({ name, id, text, row }) => {
      const db = await new Promise<IDBDatabase>((res, rej) => {
        const r = indexedDB.open(name, 3);
        r.onupgradeneeded = () => {
          const d = r.result;
          d.createObjectStore("groups", { keyPath: "key" });
          d.createObjectStore("blobs", { keyPath: ["noteId", "key"] }).createIndex(
            "noteId",
            "noteId",
          );
          d.createObjectStore("meta", { keyPath: "k" });
          d.createObjectStore("texts", { keyPath: "id" });
          d.createObjectStore("summaries", { keyPath: "b" });
          d.createObjectStore("revisions", { keyPath: ["noteId", "seq"] });
          d.createObjectStore("revisionTexts", { keyPath: ["noteId", "seq"] });
        };
        r.onsuccess = () => res(r.result);
        r.onerror = () => rej(r.error);
      });
      const tx = db.transaction(["texts", "summaries", "meta"], "readwrite");
      tx.objectStore("texts").put({ id, text });
      tx.objectStore("summaries").put({ b: `n${id.slice(-1)}`, notes: { [id]: row } });
      tx.objectStore("meta").put({ k: "rev", n: 1 });
      await new Promise<void>((res, rej) => {
        tx.oncomplete = () => res();
        tx.onerror = () => rej(tx.error);
      });
      db.close();
    },
    { name, id, text, row },
  );

  const seen = await page.evaluate(
    ([n, i]) => window.__conformance.inspect(n!, i!, "a.bin"),
    [name, id],
  );
  expect(seen.notes.map((s) => [s.id, s.rev, s.title])).toEqual([[id, "1", "Fresh title"]]);

  const stored = await page.evaluate(async (n) => {
    const db = await new Promise<IDBDatabase>((res, rej) => {
      const r = indexedDB.open(n);
      r.onsuccess = () => res(r.result);
      r.onerror = () => rej(r.error);
    });
    const parser = await new Promise<unknown>((res, rej) => {
      const r = db.transaction("meta").objectStore("meta").get("parser");
      r.onsuccess = () => res(r.result);
      r.onerror = () => rej(r.error);
    });
    db.close();
    indexedDB.deleteDatabase(n);
    return parser;
  }, name);
  expect(stored).toEqual({ k: "parser", n: PARSER_VERSION });
});
