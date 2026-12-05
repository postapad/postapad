// AC-1.9 perf measurement with 10k generated notes (desktop Chromium). Opt-in: PERF=1. Reports numbers, no gate on
// CI timing; the budgets below are only asserted when PERF_ENFORCE=1.
import type { Page } from "@playwright/test";
import { generateNotes } from "../../../fixtures/perf/generate";
import { expect, test } from "./fixtures";

const COUNT = Number(process.env.PERF_NOTES ?? 10_000);
const RUNS = 10;
const ENFORCE = process.env.PERF_ENFORCE === "1";
// AC-1.9: list first page < 200 ms, search < 300 ms p95.
const BUDGET = { sidebar: 200, search: 300 };

const p95 = (xs: number[]) => [...xs].sort((a, b) => a - b)[Math.ceil(xs.length * 0.95) - 1]!;
const median = (xs: number[]) => [...xs].sort((a, b) => a - b)[Math.floor(xs.length / 2)]!;
const now = (page: Page) => page.evaluate(() => performance.now());

test.skip(!process.env.PERF, "opt-in: set PERF=1");
test.describe.configure({ timeout: 600_000 });

test("10k notes: sidebar open, search, note switch", async ({ page, browserName }, testInfo) => {
  test.skip(browserName !== "chromium", "AC-1.9 is defined for desktop Chromium");
  await page.addInitScript(() => {
    (window as unknown as { __postapadE2E: boolean }).__postapadE2E = true;
  });
  await page.goto("/");
  await page.waitForFunction(() => "__postapadTest" in globalThis && "__postapadEditor" in window);

  // Seed IndexedDB directly (importing 10k files one by one is far slower than the measured paths). One real
  // note is imported first and its stored row is the template: each generated note is that row with its own
  // id, text and size, so the row shape always matches what IdbBackend itself wrote.
  const notes = generateNotes(COUNT);
  const seedStart = Date.now();
  await page.getByTestId("import-input").setInputFiles({
    name: "template.md",
    mimeType: "text/markdown",
    buffer: Buffer.from(notes[0]!.text, "utf8"),
  });
  await expect(page.getByTestId("note-row")).toHaveCount(1);
  const BATCH = 1000;
  for (let i = 0; i < notes.length; i += BATCH) {
    await page.evaluate(
      async ({ batch, first }) => {
        const db = await new Promise<IDBDatabase>((res, rej) => {
          const r = indexedDB.open("postapad-notes");
          r.onsuccess = () => res(r.result);
          r.onerror = () => rej(r.error);
        });
        const tx = db.transaction("notes", "readwrite");
        const store = tx.objectStore("notes");
        const all = await new Promise<Record<string, unknown>[]>((res) => {
          const q = store.getAll();
          q.onsuccess = () => res(q.result as Record<string, unknown>[]);
        });
        const tpl = all[0]!;
        for (const [k, n] of batch.entries()) {
          const id = /^---\nid: (\w{26})\n/.exec(n.text)![1]!;
          const row = {
            ...tpl,
            id,
            textId: id,
            text: n.text,
            size: new TextEncoder().encode(n.text).length,
            modifiedAt: 1_700_000_000_000 + (first + k) * 1000,
            rev: `perf-${first + k}`,
          };
          store.put(row);
        }
        await new Promise<void>((res, rej) => {
          tx.oncomplete = () => res();
          tx.onerror = () => rej(tx.error);
        });
        db.close();
      },
      { batch: notes.slice(i, i + BATCH), first: i },
    );
  }
  const seedMs = Date.now() - seedStart;

  // Sidebar open: reload until the first note row is painted.
  const open: number[] = [];
  for (let r = 0; r < RUNS; r++) {
    const t0 = Date.now();
    await page.reload();
    await page.getByTestId("note-row").first().waitFor();
    await page.evaluate(() => new Promise((res) => requestAnimationFrame(() => res(null))));
    open.push(Date.now() - t0);
  }

  // Search: from typing the (unique-token) query to the single filtered row.
  const search: number[] = [];
  const box = page.getByTestId("note-search");
  for (let r = 0; r < RUNS; r++) {
    const token = `zq${(r * 997 + 13) % COUNT}q`;
    await box.fill("");
    await expect(page.getByTestId("note-row").first()).toBeVisible();
    const t0 = await now(page);
    await box.fill(token);
    await expect(page.getByTestId("note-row")).toHaveCount(1);
    search.push((await now(page)) - t0);
  }
  await box.fill("");

  // Note switch: click a row, wait until the editor shows that note's body.
  const sw: number[] = [];
  for (let r = 0; r < RUNS; r++) {
    const row = page.getByTestId("note-row").nth(r + 1);
    const title = (await row.getByTestId("note-title").textContent())!;
    const t0 = await now(page);
    await row.click();
    await page.waitForFunction(
      (t) =>
        (window as unknown as { __postapadEditor: { getValue(): string } }).__postapadEditor
          .getValue()
          .startsWith(`# ${t}`),
      title,
    );
    sw.push((await now(page)) - t0);
  }

  const rows = await page.getByTestId("note-row").count();
  const report = {
    notes: COUNT,
    rowsInDom: rows,
    seedMs,
    sidebarOpenMs: { median: median(open), p95: p95(open) },
    searchMs: { median: median(search), p95: p95(search) },
    noteSwitchMs: { median: median(sw), p95: p95(sw) },
    budgets: BUDGET,
  };
  console.log(`PERF ${JSON.stringify(report)}`);
  await testInfo.attach("perf.json", {
    body: JSON.stringify(report, null, 2),
    contentType: "application/json",
  });
  if (ENFORCE) {
    expect(p95(open)).toBeLessThan(BUDGET.sidebar);
    expect(p95(search)).toBeLessThan(BUDGET.search);
  }
});
