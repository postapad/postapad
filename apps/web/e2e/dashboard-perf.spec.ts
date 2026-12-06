// Dashboard performance at 10k generated notes (desktop Chromium). Opt-in: PERF=1. Reports numbers only; the
// budgets are asserted only with PERF_ENFORCE=1, never as a gate (timing must not decide correctness).
import type { Page } from "@playwright/test";
import { generateNotes } from "../../../fixtures/perf/generate";
import { expect, test } from "./fixtures";
import { seedNotes } from "./support/seed";

const COUNT = Number(process.env.PERF_NOTES ?? 10_000);
const RUNS = 5;
const ENFORCE = process.env.PERF_ENFORCE === "1";
const BUDGET = { open: 300, tab: 100, sort: 100, maxRows: 80 };

const median = (xs: number[]) => [...xs].sort((a, b) => a - b)[Math.floor(xs.length / 2)]!;
const now = (page: Page) => page.evaluate(() => performance.now());
const frame = (page: Page) =>
  page.evaluate(() => new Promise((res) => requestAnimationFrame(() => res(null))));

test.skip(!process.env.PERF, "opt-in: set PERF=1");
test.describe.configure({ timeout: Number(process.env.PERF_TIMEOUT ?? 600_000) });

test("10k notes: dashboard open, tab switch, sort, scroll", async ({
  page,
  browserName,
}, testInfo) => {
  test.skip(browserName !== "chromium", "the budget is defined for desktop Chromium");
  await page.addInitScript(() => {
    (window as unknown as { __postapadE2E: boolean }).__postapadE2E = true;
  });
  await page.goto("/");
  await page.waitForFunction(() => "__postapadTest" in globalThis && "__postapadEditor" in window);
  await seedNotes(
    page,
    generateNotes(COUNT).map((n) => n.text),
  );

  // The first open follows a reload (cold); the others close the view with Escape and open it again.
  await page.reload();
  await page.getByTestId("note-row").first().waitFor();
  const open: number[] = [];
  for (let r = 0; r < RUNS; r++) {
    const t0 = await now(page);
    await page.getByTestId("open-dashboard").click();
    await page.getByTestId("dash-row").first().waitFor();
    await frame(page);
    open.push((await now(page)) - t0);
    if (r < RUNS - 1) {
      await page.getByTestId("dash-scroll").focus();
      await page.keyboard.press("Escape");
      await expect(page.getByTestId("dashboard")).toHaveCount(0);
    }
  }

  const tab: number[] = [];
  const sort: number[] = [];
  for (let r = 0; r < RUNS; r++) {
    // The generated notes are old, so Recent is empty: switching to it and back covers both list sizes.
    let t0 = await now(page);
    await page.getByTestId("dash-tab-recent").click();
    await page.getByTestId("dash-empty").waitFor();
    await frame(page);
    tab.push((await now(page)) - t0);
    t0 = await now(page);
    await page.getByTestId("dash-tab-all").click();
    await page.getByTestId("dash-row").first().waitFor();
    await frame(page);
    tab.push((await now(page)) - t0);

    t0 = await now(page);
    await page.getByTestId("dash-head-name").click();
    await page.getByTestId("dash-row").first().waitFor();
    await frame(page);
    sort.push((await now(page)) - t0);
  }

  const scroll = page.getByTestId("dash-scroll");
  let maxRows = 0;
  for (const y of [0, 50_000, 200_000, 400_000]) {
    await scroll.evaluate((el, top) => el.scrollTo(0, top), y);
    await frame(page);
    maxRows = Math.max(maxRows, await page.getByTestId("dash-row").count());
  }

  const report = {
    notes: COUNT,
    viewOpenMs: { cold: Math.round(open[0]!), median: median(open), all: open.map(Math.round) },
    tabSwitchMs: { median: median(tab) },
    sortMs: { median: median(sort) },
    maxRowsInDom: maxRows,
    budgets: BUDGET,
  };
  console.log(`PERF-DASH ${JSON.stringify(report)}`);
  await testInfo.attach("perf-dashboard.json", {
    body: JSON.stringify(report, null, 2),
    contentType: "application/json",
  });
  if (ENFORCE) {
    expect(median(open)).toBeLessThan(BUDGET.open);
    expect(median(tab)).toBeLessThan(BUDGET.tab);
    expect(median(sort)).toBeLessThan(BUDGET.sort);
    expect(maxRows).toBeLessThan(BUDGET.maxRows);
  }
});
