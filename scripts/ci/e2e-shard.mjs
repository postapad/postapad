#!/usr/bin/env node
// Splits the web e2e spec files into CI shards by measured run time, not by test count.
//
// Playwright's own --shard cuts the file list by test count, so one file with many quick tests
// (storage-idb) fills a whole shard while another shard gets all the slow editor specs.
// This script spreads the files so every shard gets about the same seconds of work.
//
//   node scripts/ci/e2e-shard.mjs --project webkit --shard 2/6 --out apps/web/shard.txt
//     writes the spec files of shard 2 of 6 for Playwright's --test-list (paths relative to
//     apps/web/e2e, the test dir, which is what --test-list matches against).
//
//   node scripts/ci/e2e-shard.mjs --times-from job1.log job2.log ...
//     refreshes apps/web/e2e/shard-times.json from the "list" reporter output of CI e2e jobs
//     (for example `gh run view <run> --log`). Run it when the shards drift apart.
//
// Every spec file lands in exactly one shard: a file missing from the times table (a new spec)
// gets the median time of its project, so nothing is ever left out.
import { readFileSync, readdirSync, writeFileSync } from "node:fs";
import { join, relative, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const ROOT = fileURLToPath(new URL("../..", import.meta.url));
const E2E = join(ROOT, "apps", "web", "e2e");
const TIMES = join(E2E, "shard-times.json");

// Playwright's default testMatch: **/*.@(spec|test).?(c|m)[jt]s?(x)
const SPEC = /\.(spec|test)\.[cm]?[jt]sx?$/;
// Runs against the real relay from its own Playwright config (playwright.relay.config.ts), not in a shard.
const OWN_CONFIG = new Set(["share-relay.spec.ts"]);

/** Spec files under `dir`, as posix paths relative to `base`, sorted. */
export function listSpecs(dir = E2E, base = E2E) {
  const out = [];
  const walk = (d) => {
    for (const e of readdirSync(d, { withFileTypes: true })) {
      const p = join(d, e.name);
      if (e.isDirectory()) walk(p);
      else if (SPEC.test(e.name) && !OWN_CONFIG.has(e.name))
        out.push(relative(base, p).split("\\").join("/"));
    }
  };
  walk(dir);
  return out.sort();
}

const median = (values) => {
  if (values.length === 0) return 20;
  const s = [...values].sort((a, b) => a - b);
  const m = Math.floor(s.length / 2);
  return s.length % 2 ? s[m] : (s[m - 1] + s[m]) / 2;
};

/**
 * Splits `files` into `n` shards of about equal total time (longest first, each into the
 * currently lightest shard). Deterministic: ties go by file name and by lowest shard index.
 * @param {string[]} files
 * @param {Record<string, number>} times seconds per file; unknown files get the median
 * @param {number} n
 * @returns {string[][]}
 */
export function partition(files, times, n) {
  if (!Number.isInteger(n) || n < 1) throw new Error(`bad shard count: ${n}`);
  const known = files.map((f) => times[f]).filter((t) => typeof t === "number");
  const fallback = median(known);
  const weight = (f) => (typeof times[f] === "number" ? times[f] : fallback);
  const order = [...files].sort((a, b) => weight(b) - weight(a) || (a < b ? -1 : a > b ? 1 : 0));
  const shards = Array.from({ length: n }, () => ({ load: 0, files: [] }));
  for (const f of order) {
    let best = shards[0];
    for (const s of shards) if (s.load < best.load) best = s;
    best.load += weight(f);
    best.files.push(f);
  }
  return shards.map((s) => s.files.sort());
}

/**
 * Seconds per spec file (relative to e2e/) and project from Playwright "list" reporter output, e.g.
 * `  ✓  12 [webkit] › e2e/board.spec.ts:40:1 › title (3.2s)`. Retries add up; skipped tests count 0.
 * @returns {Record<string, Record<string, number>>}
 */
export function parseTimes(text) {
  const out = {};
  const line =
    /\[([\w-]+)\] › e2e\/([^\s:]+\.(?:spec|test)\.[cm]?[jt]sx?):\d+:\d+ › .*?(?:\((\d+(?:\.\d+)?)(ms|s|m)\))?\s*$/;
  for (const raw of text.split(/\r?\n/)) {
    // GitHub log lines start with a timestamp; colour codes may be left in.
    // eslint-disable-next-line no-control-regex -- strips terminal colour codes (ESC [ ... m)
    const m = line.exec(raw.replace(/\x1b\[[0-9;]*m/g, ""));
    if (!m) continue;
    const [, project, file, value, unit] = m;
    // A skipped test prints no time; it still marks the file as known (0 s on this project).
    const secs = value ? Number(value) * (unit === "ms" ? 0.001 : unit === "m" ? 60 : 1) : 0;
    out[project] ??= {};
    out[project][file] = (out[project][file] ?? 0) + secs;
  }
  return out;
}

function readTimes() {
  try {
    return JSON.parse(readFileSync(TIMES, "utf8"));
  } catch {
    return {};
  }
}

function main(argv) {
  const arg = (name) => {
    const i = argv.indexOf(name);
    return i >= 0 ? argv[i + 1] : undefined;
  };

  const logsAt = argv.indexOf("--times-from");
  if (logsAt >= 0) {
    const logs = argv.slice(logsAt + 1);
    if (logs.length === 0) throw new Error("--times-from needs log files");
    const parsed = parseTimes(logs.map((f) => readFileSync(f, "utf8")).join("\n"));
    const specs = new Set(listSpecs());
    const times = readTimes();
    for (const [project, files] of Object.entries(parsed)) {
      const next = {};
      for (const [file, secs] of Object.entries(files).sort(([a], [b]) => (a < b ? -1 : 1)))
        if (specs.has(file)) next[file] = Math.round(secs * 10) / 10;
      times[project] = next;
    }
    writeFileSync(TIMES, JSON.stringify(times, null, 2) + "\n");
    for (const [project, files] of Object.entries(parsed))
      console.log(`${project}: ${Object.keys(files).length} files`);
    return;
  }

  const project = arg("--project");
  const m = /^(\d+)\/(\d+)$/.exec(arg("--shard") ?? "");
  if (!project || !m) throw new Error("usage: --project <name> --shard <k>/<n> [--out file]");
  const [k, n] = [Number(m[1]), Number(m[2])];
  if (k < 1 || k > n) throw new Error(`shard ${k} is not within 1..${n}`);
  const shards = partition(listSpecs(), readTimes()[project] ?? {}, n);
  const text = shards[k - 1].join("\n") + "\n";
  const out = arg("--out");
  if (out) writeFileSync(out, text);
  else process.stdout.write(text);
}

if (process.argv[1] && resolve(fileURLToPath(import.meta.url)) === resolve(process.argv[1])) {
  main(process.argv.slice(2));
}
