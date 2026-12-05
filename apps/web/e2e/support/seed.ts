// Seeds notes straight into the app's IndexedDB (schema v2 of src/storage/idb-backend.ts), far faster than
// importing files one by one. Each note gets the summary row IdbBackend itself would write (core's textFacts +
// id, group, rev, times) in its `summaries` bucket (trash state + last id character) and its exact text in
// `texts`. The app must have opened the database once (it creates the stores); reload afterwards.
import type { Page } from "@playwright/test";
import { textFacts } from "@postapad/core";

export interface SeedOptions {
  /** `modifiedAt` of the first note; each next note is one second later. */
  readonly firstModified?: number;
}

export async function seedNotes(
  page: Page,
  texts: readonly string[],
  options: SeedOptions = {},
): Promise<void> {
  const first = options.firstModified ?? 1_700_000_000_000;
  const BATCH = 1000;
  for (let i = 0; i < texts.length; i += BATCH) {
    const rows = texts.slice(i, i + BATCH).map((text, k) => {
      const facts = textFacts(text);
      if (facts.textId === null) throw new Error("seeded notes need an id");
      const n = i + k;
      return {
        text,
        row: {
          ...facts,
          id: facts.textId,
          group: "",
          rev: `seed-${n}`,
          modifiedAt: first + n * 1000,
          trashedAt: null,
        },
      };
    });
    await page.evaluate(async (batch) => {
      const db = await new Promise<IDBDatabase>((res, rej) => {
        const r = indexedDB.open("postapad-notes");
        r.onsuccess = () => res(r.result);
        r.onerror = () => rej(r.error);
      });
      type Notes = Record<string, unknown>;
      const tx = db.transaction(["summaries", "texts"], "readwrite");
      const summaries = tx.objectStore("summaries");
      const all = await new Promise<{ b: string; notes: Notes }[]>((res) => {
        const q = summaries.getAll();
        q.onsuccess = () => res(q.result as { b: string; notes: Notes }[]);
      });
      const buckets = new Map(all.map((bucket) => [bucket.b, bucket.notes]));
      for (const { text, row } of batch) {
        const b = "n" + row.id.slice(-1); // bucket of a note outside the trash
        const notes = buckets.get(b) ?? {};
        notes[row.id] = row;
        buckets.set(b, notes);
        tx.objectStore("texts").put({ id: row.id, text });
      }
      for (const [b, notes] of buckets) summaries.put({ b, notes });
      await new Promise<void>((res, rej) => {
        tx.oncomplete = () => res();
        tx.onerror = () => rej(tx.error);
      });
      db.close();
    }, rows);
  }
}
