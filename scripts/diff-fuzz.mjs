// Differential fuzz: the TypeScript core against the Rust core (`postapad debug batch`) on
// seeded, structure-aware generated notes and edit operations (some with random mutations),
// labels.json files and writes, file names and link writing. Both sides print the canonical
// JSON of crates/postapad-cli/src/debug.rs; the lines must be byte-identical.
//
//   node scripts/diff-fuzz.mjs [--cases N] [--seed S] [--budget SECONDS] [--only INDEX]
//                              [--bin PATH] [--out DIR] [--max-failures K]
//
// Defaults: 2000 cases, random seed (printed), no time budget, `target/debug/postapad`, which is
// always rebuilt with `cargo build -p postapad-cli` first (unless --bin or POSTAPAD_BIN is given).
// A failing case is minimized and written to a temp directory;
// reproduce with the printed seed and `--only`. Exit code 1 on any mismatch.
import { spawnSync } from "node:child_process";
import { mkdirSync, readFileSync, readdirSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { resolveCliBin } from "./lib/cli-bin.mjs";
import { canonical, runRequest } from "./lib/debug-json.mjs";
import { LABEL_SET, generateCase } from "./lib/diff-gen.mjs";
import { generateLabelsCase } from "./lib/labels-gen.mjs";
import { generateBacklinksCase, generateFlattenCase, generateLinkCase } from "./lib/link-gen.mjs";
import { generateNameCase } from "./lib/name-gen.mjs";

const ROOT = fileURLToPath(new URL("..", import.meta.url));

function parseArgs(argv) {
  const o = {
    cases: 2000,
    seed: undefined,
    budget: Infinity,
    only: undefined,
    bin: undefined,
    out: undefined,
    maxFailures: 3,
  };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    const v = () => argv[++i];
    if (a === "--cases") o.cases = Number(v());
    else if (a === "--seed") o.seed = Number(v()) >>> 0;
    else if (a === "--budget") o.budget = Number(v());
    else if (a === "--only") o.only = Number(v());
    else if (a === "--bin") o.bin = v();
    else if (a === "--out") o.out = v();
    else if (a === "--max-failures") o.maxFailures = Number(v());
    else throw new Error(`unknown argument ${a}`);
  }
  o.seed ??= Math.floor(Math.random() * 2 ** 32) >>> 0;
  return o;
}

/** Rust side: one line of canonical JSON per request; `{"error":"crash"}` when the process dies. */
function runRust(bin, reqs) {
  const out = [];
  const CHUNK = 400;
  for (let i = 0; i < reqs.length; i += CHUNK) {
    const part = reqs.slice(i, i + CHUNK);
    const res = batchOnce(bin, part);
    if (res) out.push(...res);
    else for (const r of part) out.push(batchOnce(bin, [r])?.[0] ?? '{"error":"crash"}');
  }
  return out;
}

function batchOnce(bin, reqs) {
  const r = spawnSync(bin, ["debug", "batch"], {
    input: reqs.map((q) => JSON.stringify(q)).join("\n") + "\n",
    encoding: "utf8",
    maxBuffer: 1 << 30,
  });
  if (r.status !== 0) return null;
  const lines = r.stdout.split("\n").filter((l) => l !== "");
  return lines.length === reqs.length ? lines : null;
}

async function runTs(reqs) {
  const out = [];
  for (const r of reqs) {
    try {
      out.push(canonical(await runRequest(r)));
    } catch (e) {
      out.push(canonical({ error: `ts-exception: ${e?.name}: ${e?.message}` }));
    }
  }
  return out;
}

/** Requests of one case: a parse of the text and each edit op on it. */
function requestsOf(c) {
  if (c.name) return [c.name];
  if (c.writes) return [{ cmd: "labels", text: c.text, write: c.writes }];
  return [
    { cmd: "parse", text: c.text, labels: LABEL_SET },
    ...c.ops.map((op) => ({ cmd: "edit", text: c.text, labels: LABEL_SET, op })),
  ];
}

/** Which of `reqs` the two sides disagree on (parallel to `reqs`). */
async function compare(bin, reqs) {
  const [ts, rs] = [await runTs(reqs), runRust(bin, reqs)];
  return reqs.map((_, i) => (ts[i] === rs[i] ? null : { ts: ts[i], rust: rs[i] }));
}

/** Removes chunks of code points from `req.text` (`req.title`) while the two sides disagree. */
async function minimize(bin, req, deadline) {
  const field = req.cmd === "name" ? "title" : "text";
  let cps = [...req[field]];
  const withText = (arr) => ({ ...req, [field]: arr.join("") });
  for (let size = Math.max(1, cps.length >> 1); size >= 1;) {
    if (Date.now() > deadline) break;
    const starts = [];
    for (let i = 0; i + size <= cps.length; i += Math.max(1, Math.ceil(cps.length / 300)))
      starts.push(i);
    const cands = starts.map((i) => withText([...cps.slice(0, i), ...cps.slice(i + size)]));
    const res = await compare(bin, cands);
    const hit = res.findIndex((x) => x !== null);
    if (hit >= 0) {
      cps = [...cps.slice(0, starts[hit]), ...cps.slice(starts[hit] + size)];
      if (size > cps.length) size = Math.max(1, cps.length >> 1);
    } else if (size === 1) break;
    else size = Math.max(1, size >> 1);
  }
  return withText(cps);
}

function firstDifference(a, b) {
  let i = 0;
  while (i < a.length && i < b.length && a[i] === b[i]) i++;
  const from = Math.max(0, i - 40);
  return `at char ${i}\n    ts:   ...${a.slice(from, i + 60)}\n    rust: ...${b.slice(from, i + 60)}`;
}

function corpusCases() {
  const base = join(ROOT, "fixtures", "format");
  const files = [];
  for (const dir of [base, join(base, "edit")]) {
    for (const n of readdirSync(dir).sort())
      if (n.endsWith(".md") && n !== "README.md") files.push(join(dir, n));
  }
  return files.map((f, i) => ({
    index: -1 - i,
    text: readFileSync(f).toString("utf8"),
    ops: [
      { op: "toggleCheckbox", index: 0 },
      { op: "resolveLabel", index: 0 },
      { op: "unresolveLabel", index: 0 },
      { op: "renameLabel", from: "중요", to: "긴급" },
      { op: "renameLabel", from: "긴급", to: "a~~" },
    ],
    file: f,
  }));
}

/** The labels corpus files, each with one identity write and one that drops the first entry. */
function labelsCorpusCases() {
  const base = join(ROOT, "fixtures", "labels");
  const names = readdirSync(base)
    .filter((n) => n.endsWith(".json") && !/^manifest|schema/.test(n))
    .sort();
  return names.map((n, i) => ({
    index: -1 - i,
    text: readFileSync(join(base, n)).toString("utf8"),
    writes: [
      [0, 1, 2].map((from) => ({ from, keep: true })),
      [1, 2].map((from) => ({ from, keep: true })),
      [{ name: "new", color: "red", slot: 2 }],
      [],
    ],
    file: n,
  }));
}

async function main() {
  const o = parseArgs(process.argv.slice(2));
  const bin = resolveCliBin({ explicit: o.bin, root: ROOT });
  const started = Date.now();
  const outDir = o.out ?? join(tmpdir(), `postapad-diff-fuzz-${o.seed}`);
  console.log(`diff-fuzz: seed=${o.seed} cases=${o.only ?? o.cases} bin=${bin}`);

  let cases;
  if (o.only !== undefined)
    cases = [
      generateCase(o.seed, o.only),
      generateLabelsCase(o.seed, o.only),
      generateNameCase(o.seed, o.only),
      generateLinkCase(o.seed, o.only),
      generateBacklinksCase(o.seed, o.only),
      generateFlattenCase(o.seed, o.only),
    ];
  else cases = [];
  const failures = [];
  let ran = 0;
  let requests = 0;

  const runChunk = async (chunk) => {
    const reqs = chunk.flatMap((c) => requestsOf(c).map((r) => ({ c, r })));
    const res = await compare(
      bin,
      reqs.map((x) => x.r),
    );
    requests += reqs.length;
    ran += chunk.length;
    for (let i = 0; i < reqs.length; i++) {
      if (res[i] && failures.length < o.maxFailures && !failures.some((f) => f.c === reqs[i].c)) {
        failures.push({ c: reqs[i].c, r: reqs[i].r, diff: res[i] });
      }
    }
  };

  if (o.only !== undefined) await runChunk(cases);
  else {
    await runChunk(corpusCases());
    await runChunk(labelsCorpusCases());
    for (let i = 0; i < o.cases && failures.length < o.maxFailures; i += 200) {
      if ((Date.now() - started) / 1000 > o.budget) {
        console.log(`diff-fuzz: time budget of ${o.budget}s reached`);
        break;
      }
      const chunk = [];
      for (let j = i; j < Math.min(o.cases, i + 200); j++) {
        chunk.push(
          generateCase(o.seed, j),
          generateLabelsCase(o.seed, j),
          generateNameCase(o.seed, j),
          generateLinkCase(o.seed, j),
          generateBacklinksCase(o.seed, j),
          generateFlattenCase(o.seed, j),
        );
      }
      await runChunk(chunk);
    }
  }

  for (const f of failures) {
    mkdirSync(outDir, { recursive: true });
    const min = await minimize(bin, f.r, Date.now() + 20000);
    const kind = f.c.writes ? "labels-" : f.c.name ? "name-" : "";
    const name = f.c.index >= 0 ? `${kind}case-${f.c.index}` : `${kind}corpus-${-f.c.index}`;
    const ext = f.c.writes ? "json" : f.c.name ? "txt" : "md";
    const [d] = await compare(bin, [min]);
    writeFileSync(join(outDir, `${name}.${ext}`), f.r.text ?? f.r.title);
    writeFileSync(join(outDir, `${name}.min.${ext}`), min.text ?? min.title);
    writeFileSync(join(outDir, `${name}.request.json`), JSON.stringify(min, null, 2));
    writeFileSync(join(outDir, `${name}.ts.json`), (d ?? f.diff).ts + "\n");
    writeFileSync(join(outDir, `${name}.rust.json`), (d ?? f.diff).rust + "\n");
    console.log(`\nMISMATCH ${name} (${f.r.cmd}${f.r.op ? ` ${JSON.stringify(f.r.op)}` : ""})`);
    console.log(`  minimized text: ${JSON.stringify(min.text ?? min.title)}`);
    console.log(`  ${firstDifference((d ?? f.diff).ts, (d ?? f.diff).rust)}`);
    console.log(`  files: ${outDir}`);
    if (f.c.index >= 0)
      console.log(`  reproduce: node scripts/diff-fuzz.mjs --seed ${o.seed} --only ${f.c.index}`);
  }

  const secs = ((Date.now() - started) / 1000).toFixed(1);
  console.log(
    `\ndiff-fuzz: seed=${o.seed} cases=${ran} requests=${requests} mismatches=${failures.length} time=${secs}s`,
  );
  process.exit(failures.length > 0 ? 1 : 0);
}

main().catch((e) => {
  console.error(e);
  process.exit(2);
});
