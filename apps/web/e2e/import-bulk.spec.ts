// Importing many files stores every one of them, byte for byte (never silently dropped).
// The count and the texts are read from IndexedDB itself, not from the app's in-memory index.
import { generateNotes } from "../../../fixtures/perf/generate";
import { expect, test } from "./fixtures";

// Files are stored in chunked transactions (one commit per chunk). IMPORT_NOTES overrides the count to measure.
const full = (browserName: string) => browserName !== "webkit";
test.describe.configure({ timeout: 240_000 });

test("importing 3,000 files (600 in WebKit) stores every one, byte-exact", async ({
  page,
  browserName,
}) => {
  const COUNT = Number(process.env.IMPORT_NOTES ?? (full(browserName) ? 3000 : 600));
  await page.goto("/");
  await page.waitForFunction(() => "__postapadTest" in globalThis);
  const notes = generateNotes(COUNT);
  const started = Date.now();
  await page.getByTestId("import-input").setInputFiles(
    notes.map((n) => ({
      name: n.name,
      mimeType: "text/markdown",
      buffer: Buffer.from(n.text, "utf8"),
    })),
  );
  await expect(page.getByTestId("io-status")).toContainText(
    `Imported ${COUNT} of ${COUNT} files.`,
    {
      timeout: 120_000,
    },
  );
  await expect(page.getByTestId("io-progress")).toHaveCount(0);
  const seconds = (Date.now() - started) / 1000;
  console.log(
    `import ${browserName}: ${COUNT} files in ${seconds.toFixed(1)} s (${(COUNT / seconds).toFixed(0)} files/s)`,
  );

  const rows = await page.evaluate(async () => {
    const db = await new Promise<IDBDatabase>((res, rej) => {
      const r = indexedDB.open("postapad-notes");
      r.onsuccess = () => res(r.result);
      r.onerror = () => rej(r.error);
    });
    const all = await new Promise<{ id: string; text: string }[]>((res) => {
      const q = db.transaction("texts").objectStore("texts").getAll(); // exact note texts (schema v2)
      q.onsuccess = () => res(q.result as { id: string; text: string }[]);
    });
    db.close();
    return all.map((r) => r.text);
  });
  expect(rows).toHaveLength(COUNT);
  const stored = new Set(rows);
  expect(stored.size).toBe(COUNT);
  for (let i = 0; i < COUNT; i += 37) expect(stored.has(notes[i]!.text), notes[i]!.name).toBe(true);
  expect(stored.has(notes[COUNT - 1]!.text)).toBe(true);
  // The sidebar index caught up too.
  await expect
    .poll(() =>
      page.evaluate(
        () =>
          (globalThis as unknown as { __postapadTest: { ids(): string[] } }).__postapadTest.ids()
            .length,
      ),
    )
    .toBe(COUNT);
});
