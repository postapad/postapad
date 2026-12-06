// Desktop performance with a generated 10k-note folder vault. Opt-in: PERF=1. Prints the numbers, never a gate on CI
// timing; budgets are asserted only with PERF_ENFORCE=1. Notes come from the fixtures generator (invented text).
import { _electron as electron, expect, test } from "@playwright/test";
import {
  copyFileSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { generateNotes } from "../../../fixtures/perf/generate";
import { appDir, type Hook } from "./support/desktop";

const COUNT = Number(process.env.PERF_NOTES ?? 10_000);
const RUNS = 10;
const BURST = 500;
const ENFORCE = process.env.PERF_ENFORCE === "1";
const BUDGET = { openMs: 2000, searchP95Ms: 300 };

const p95 = (xs: number[]) => [...xs].sort((a, b) => a - b)[Math.ceil(xs.length * 0.95) - 1]!;
const median = (xs: number[]) => [...xs].sort((a, b) => a - b)[Math.floor(xs.length / 2)]!;

test.skip(!process.env.PERF, "opt-in: set PERF=1");
test.describe.configure({ timeout: 900_000 });

test("10k notes in a folder vault: open, search, open note, save, external burst", async () => {
  const testInfo = test.info();
  const userData = mkdtempSync(join(tmpdir(), "postapad-perf-ud-"));
  const vault = mkdtempSync(join(tmpdir(), "postapad-perf-vault-"));
  const notes = generateNotes(COUNT);
  for (const n of notes) writeFileSync(join(vault, n.name), n.text);

  const launch = async (withHook: boolean, dataDir = userData) => {
    const t0 = Date.now();
    const app = await electron.launch({
      args: [appDir],
      env: {
        ...(process.env as Record<string, string>),
        POSTAPAD_USER_DATA: dataDir,
        POSTAPAD_VAULT: vault,
      },
    });
    const page = await app.firstWindow();
    await page.getByTestId("note-row").first().waitFor({ timeout: 240_000 });
    await page.evaluate(() => new Promise((r) => requestAnimationFrame(() => r(null))));
    const openMs = Date.now() - t0;
    if (withHook) {
      await page.addInitScript(() => {
        (window as unknown as { __postapadE2E: boolean }).__postapadE2E = true;
      });
      await page.reload();
      await page.waitForFunction(
        () => "__postapadTest" in globalThis && "__postapadEditor" in window,
      );
    }
    return { app, page, openMs };
  };
  const hook = <T>(page: import("@playwright/test").Page, fn: (h: Hook) => T | Promise<T>) =>
    page.evaluate(`(${fn.toString()})(globalThis.__postapadTest)`) as Promise<T>;

  const T = Date.now();
  const step = (m: string) => console.log(`perf step ${m} +${String(Date.now() - T)}ms`);
  const cleanup: (() => Promise<void>)[] = [];
  try {
    // First open also scans the folder for the first time; later opens read the engine's cache.
    step("files written");
    const opens: number[] = [];
    for (let r = 0; r < 3; r++) {
      const s = await launch(false);
      opens.push(s.openMs);
      await s.app.close();
    }

    step("3 opens done");
    // A fresh profile on a vault the sidecar already scanned once: the app has no cache of its own, so the
    // time is the cold open that the persisted scan index (if any) speeds up.
    const coldWithIndex: number[] = [];
    for (let r = 0; r < 2; r++) {
      const fresh = mkdtempSync(join(tmpdir(), "postapad-perf-ud-"));
      const s = await launch(false, fresh);
      coldWithIndex.push(s.openMs);
      await s.app.close();
      rmSync(fresh, { recursive: true, force: true });
    }
    console.log(`PERF-OPENS ${JSON.stringify({ opens, coldWithIndex })}`);
    const { app, page, openMs } = await launch(true);
    cleanup.push(() => app.close());
    const t0 = Date.now();
    await page.waitForFunction(
      () => (globalThis as unknown as { __postapadTest: Hook }).__postapadTest.indexed(),
      undefined,
      { polling: 25, timeout: 300_000 },
    );
    const indexMs = Date.now() - t0 + openMs;
    step("indexed");
    expect(await hook(page, (h) => h.ids().length)).toBe(COUNT);

    const search: number[] = [];
    const box = page.getByTestId("note-search");
    for (let r = 0; r < RUNS; r++) {
      await box.fill("");
      await expect(page.getByTestId("note-row").first()).toBeVisible();
      const token = `zq${(r * 997 + 13) % COUNT}q`;
      const s = await page.evaluate(() => performance.now());
      await box.fill(token);
      await expect(page.getByTestId("note-row")).toHaveCount(1);
      search.push((await page.evaluate(() => performance.now())) - s);
    }
    await box.fill("");

    step("search done");
    const openNote: number[] = [];
    for (let r = 0; r < RUNS; r++) {
      const row = page.getByTestId("note-row").nth(r + 1);
      const title = (await row.getByTestId("note-title").textContent())!;
      const s = await page.evaluate(() => performance.now());
      await row.click();
      await page.waitForFunction(
        (t) =>
          (window as unknown as { __postapadEditor: { getValue(): string } }).__postapadEditor
            .getValue()
            .startsWith(`# ${t}`),
        title,
      );
      openNote.push((await page.evaluate(() => performance.now())) - s);
    }

    step("open note done");
    // Save latency: a character typed into the open note until it is in the file on disk.
    const save: number[] = [];
    const editor = page.locator(".editor-host .cm-content");
    await editor.click();
    await page.keyboard.press("Control+End");
    for (let r = 0; r < RUNS; r++) {
      const mark = `s${r}`;
      const s = Date.now();
      await page.keyboard.type(mark);
      await expect
        .poll(
          () =>
            readdirSync(vault).some(
              (f) => f.endsWith(".md") && readFileSync(join(vault, f), "utf8").endsWith(mark),
            ),
          { intervals: [5], timeout: 30_000 },
        )
        .toBe(true);
      save.push(Date.now() - s);
    }

    step("save done");
    // External burst: BURST new files appear at once; time until the app lists them all.
    const extra = generateNotes(COUNT + BURST, 7).slice(COUNT);
    const before = await hook(page, (h) => h.ids().length);
    const b0 = Date.now();
    mkdirSync(join(vault, "burst"));
    for (const n of extra) writeFileSync(join(vault, "burst", n.name), n.text);
    const complete = await page
      .waitForFunction(
        (n) => (globalThis as unknown as { __postapadTest: Hook }).__postapadTest.ids().length >= n,
        before + BURST,
        { polling: 25, timeout: 60_000 },
      )
      .then(() => true)
      .catch(() => false);
    const burstMs = Date.now() - b0;
    const seen = (await hook(page, (h) => h.ids().length)) - before;
    await app.close();

    const report = {
      notes: COUNT,
      openToFirstListMs: { runs: opens, firstWithWarmApp: openMs },
      searchIndexReadyMs: indexMs,
      searchMs: { median: median(search), p95: p95(search) },
      openNoteMs: { median: median(openNote), p95: p95(openNote) },
      saveToDiskMs: { median: median(save), p95: p95(save) },
      externalBurst: { files: BURST, untilListedMs: burstMs, complete, seen },
      budgets: BUDGET,
    };
    console.log(`PERF ${JSON.stringify(report)}`);
    await testInfo.attach("perf.json", {
      body: JSON.stringify(report, null, 2),
      contentType: "application/json",
    });
    if (ENFORCE) {
      expect(Math.min(...opens)).toBeLessThan(BUDGET.openMs);
      expect(p95(search)).toBeLessThan(BUDGET.searchP95Ms);
    }
  } finally {
    for (const c of cleanup) await c().catch(() => undefined);
    if (process.env.PERF_KEEP_LOG) {
      try {
        copyFileSync(join(userData, "logs", "main.log"), process.env.PERF_KEEP_LOG);
      } catch {
        /* no log written */
      }
    }
    for (const dir of [userData, vault]) {
      try {
        rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 300 });
      } catch {
        /* a closing process may still hold a file; the OS temp folder is cleaned later */
      }
    }
  }
});
