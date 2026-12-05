// What the app does when its notes database cannot be used: a failed schema upgrade leaves the old database
// untouched, and unsaved text waiting in the pending mirror is never "recovered" into the in-memory fallback
// (where it would be lost when the tab closes). A database of a newer app version is left alone: the tab asks
// for a reload and stays read-only.
import type { Page } from "@playwright/test";
import { ulid } from "@postapad/core";
import { expect, test } from "./fixtures";

const DB = "postapad-notes";
const PENDING = "postapad:pending:";

/** Replaces the app's database with one made by `create` (runs with the app's own connection released). */
async function replaceDatabase(page: Page, version: number, rows: unknown[]): Promise<void> {
  await page.evaluate(
    async ({ DB, version, rows }) => {
      await new Promise<void>((res, rej) => {
        const r = indexedDB.deleteDatabase(DB);
        r.onsuccess = () => res();
        r.onerror = () => rej(r.error);
      });
      const db = await new Promise<IDBDatabase>((res, rej) => {
        const r = indexedDB.open(DB, version);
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
      const tx = db.transaction("notes", "readwrite");
      for (const row of rows) tx.objectStore("notes").put(row);
      await new Promise<void>((res, rej) => {
        tx.oncomplete = () => res();
        tx.onerror = () => rej(tx.error);
      });
      db.close();
    },
    { DB, version, rows },
  );
}

const databaseState = (page: Page) =>
  page.evaluate(async (DB) => {
    const db = await new Promise<IDBDatabase>((res, rej) => {
      const r = indexedDB.open(DB);
      r.onsuccess = () => res(r.result);
      r.onerror = () => rej(r.error);
    });
    const stores = Array.from(db.objectStoreNames).sort();
    const ids = stores.includes("notes")
      ? await new Promise<string[]>((res, rej) => {
          const r = db.transaction("notes").objectStore("notes").getAllKeys();
          r.onsuccess = () => res(r.result as string[]);
          r.onerror = () => rej(r.error);
        })
      : [];
    const out = { version: db.version, stores, ids };
    db.close();
    return out;
  }, DB);

async function start(page: Page, pendingId: string, pendingText: string): Promise<void> {
  await page.evaluate(
    ([k, v]) => localStorage.setItem(k!, v!),
    [PENDING + pendingId, JSON.stringify({ text: pendingText, at: 1 })],
  );
  await page.reload();
}

const pendingLeft = (page: Page, id: string) =>
  page.evaluate((k) => localStorage.getItem(k), PENDING + id);

test("a failed upgrade keeps the old database and the unsaved text", async ({
  page,
  allowProblems,
}) => {
  allowProblems(); // the aborted upgrade reports its error to the page
  await page.goto("/");
  await page.waitForFunction(() => "__postapadTest" in globalThis);
  // A version 1 database whose upgrade cannot finish (a row the upgrade cannot read stands in for any failure,
  // e.g. storage full): the whole upgrade must roll back.
  const good = ulid();
  const bad = ulid();
  await replaceDatabase(page, 1, [
    {
      id: good,
      text: `---
id: ${good}
postapad: 1
---
kept
`,
      group: "",
      rev: "1",
    },
    { id: bad, group: "", rev: "2" },
  ]);
  const pendingId = ulid();
  const pendingText = `---
id: ${pendingId}
postapad: 1
---
unsaved words
`;
  await start(page, pendingId, pendingText);

  await expect(page.getByTestId("banner-volatile")).toBeVisible();
  await expect(page.getByTestId("new-note")).toHaveAttribute("aria-disabled", "false"); // startup finished
  await expect(page.getByTestId("banner-recovery")).toHaveCount(0);
  expect(await pendingLeft(page, pendingId)).toBe(JSON.stringify({ text: pendingText, at: 1 }));
  expect(await databaseState(page)).toEqual({
    version: 1,
    stores: ["blobs", "groups", "meta", "notes"],
    ids: [good, bad].sort(),
  });
});

test("a database of a newer app version is left alone: reload notice, read-only, mirror kept", async ({
  page,
}) => {
  await page.goto("/");
  await page.waitForFunction(() => "__postapadTest" in globalThis);
  await replaceDatabase(page, 99, []);
  const pendingId = ulid();
  const pendingText = `---
id: ${pendingId}
postapad: 1
---
unsaved words
`;
  await start(page, pendingId, pendingText);

  await expect(page.getByTestId("banner-reload")).toBeVisible();
  await expect(page.getByTestId("banner-volatile")).toHaveCount(0);
  await expect(page.getByTestId("sidebar-empty").or(page.getByTestId("note-list"))).toBeVisible();
  await page.waitForTimeout(300); // startup has nothing left to do; recovery would have run by now
  await expect(page.getByTestId("new-note")).toHaveAttribute("aria-disabled", "true");
  await expect(page.getByTestId("banner-recovery")).toHaveCount(0);
  expect(await pendingLeft(page, pendingId)).toBe(JSON.stringify({ text: pendingText, at: 1 }));
  expect((await databaseState(page)).version).toBe(99);
});
