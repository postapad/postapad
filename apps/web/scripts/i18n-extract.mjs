// Extract t("key", "English fallback") calls from <SRC_DIR> into <I18N_DIR>/en.json and report missing/stale keys
// in the other language files.
// Usage: node scripts/i18n-extract.mjs [--check]
//   (default)  writes en.json, prints missing/stale per language (exit 0)
//   --check    writes nothing; exit 1 if any language lacks a key or a t() call cannot be parsed.
//              Local check only (npm run i18n:check), NOT a CI gate (missing translations are a local warning only).
// Plain Node, no dependencies.
import { readFileSync, writeFileSync, readdirSync, existsSync, statSync } from "node:fs";
import { join, relative, dirname } from "node:path";
import { fileURLToPath } from "node:url";

const root = join(dirname(fileURLToPath(import.meta.url)), "..");
const srcDir = join(root, "src"); // where t() calls live
const i18nDir = join(srcDir, "i18n"); // CHANGE: where the JSON dictionaries live
const LANGS = ["ko"]; // every non-English UI language; keep in sync with src/i18n/index.ts LANGS
const check = process.argv.includes("--check");

function* walk(dir) {
  for (const n of readdirSync(dir)) {
    const p = join(dir, n);
    if (statSync(p).isDirectory()) {
      if (n !== "i18n" && n !== "node_modules") yield* walk(p);
    } else if (/\.tsx?$/.test(n)) yield p;
  }
}

const ESC = { n: "\n", t: "\t", r: "\r", b: "\b", f: "\f", v: "\v", 0: "\0" };

/** Parse a string literal starting at src[i] (quote char). Returns [value, nextIndex] or null. */
function readString(src, i) {
  const q = src[i];
  if (q !== '"' && q !== "'" && q !== "`") return null;
  let out = "";
  for (let j = i + 1; j < src.length; j++) {
    const c = src[j];
    if (c === "\\") {
      const d = src[++j];
      if (d === "u") {
        out += String.fromCharCode(parseInt(src.substr(j + 1, 4), 16));
        j += 4;
      } else if (d === "x") {
        out += String.fromCharCode(parseInt(src.substr(j + 1, 2), 16));
        j += 2;
      } else if (d === "\n") {
        /* line continuation */
      } else out += ESC[d] ?? d;
    } else if (c === q) return [out, j + 1];
    else if (q === "`" && c === "$" && src[j + 1] === "{")
      return null; // interpolation: unsupported (use {name} vars)
    else out += c;
  }
  return null;
}

const skipWs = (s, i) => {
  while (i < s.length && /\s/.test(s[i])) i++;
  return i;
};

/** Read "a" + "b" concatenation of literals (lets long fallbacks span lines). */
function readConcat(src, i) {
  const r = readString(src, skipWs(src, i));
  if (!r) return null;
  let [val, j] = r;
  for (;;) {
    const k = skipWs(src, j);
    if (src[k] !== "+") break;
    const n = readString(src, skipWs(src, k + 1));
    if (!n) break;
    val += n[0];
    j = n[1];
  }
  return [val, j];
}

const found = new Map(); // key -> { text, files:Set }
const problems = [];
for (const file of walk(srcDir)) {
  const src = readFileSync(file, "utf8");
  // A call to a bare `t(` whose first argument starts with a quote. `obj.t(` and `foot(` are not matched.
  const re = /(?<![\w$.])t\(\s*(?=["'`])/g;
  let m;
  while ((m = re.exec(src))) {
    const rel = relative(root, file).replaceAll("\\", "/");
    const line = src.slice(0, m.index).split("\n").length;
    const k = readConcat(src, m.index + m[0].length);
    if (!k) {
      problems.push(`${rel}:${line}: cannot parse key`);
      continue;
    }
    const c = skipWs(src, k[1]);
    if (src[c] !== ",") {
      problems.push(`${rel}:${line}: no fallback argument`);
      continue;
    }
    const f = readConcat(src, c + 1);
    if (!f) {
      problems.push(`${rel}:${line}: fallback is not a plain string literal`);
      continue;
    }
    const prev = found.get(k[0]);
    if (prev && prev.text !== f[0])
      problems.push(`${rel}:${line}: key "${k[0]}" has conflicting fallback`);
    if (!prev) found.set(k[0], { text: f[0], files: new Set() });
    found.get(k[0]).files.add(rel);
  }
}

const keys = [...found.keys()].sort(); // sorted: stable diffs, fewer merge conflicts
const en = Object.fromEntries(keys.map((k) => [k, found.get(k).text]));
const json = (o) => JSON.stringify(o, null, 2) + "\n";
if (!check) writeFileSync(join(i18nDir, "en.json"), json(en));
console.log(`${keys.length} keys found${check ? "" : " -> en.json written"}`);
for (const p of problems) console.log("WARN " + p);

let missingTotal = 0;
for (const l of LANGS) {
  const p = join(i18nDir, `${l}.json`);
  const dict = existsSync(p) ? JSON.parse(readFileSync(p, "utf8")) : {};
  const missing = keys.filter((k) => !(k in dict));
  const stale = Object.keys(dict).filter((k) => !(k in en));
  missingTotal += missing.length;
  console.log(`[${l}] missing ${missing.length}, stale ${stale.length}`);
  for (const k of missing) console.log(`  missing: ${k} = ${JSON.stringify(en[k])}`);
  for (const k of stale) console.log(`  stale: ${k}`);
}
if (check && (missingTotal > 0 || problems.length > 0)) process.exit(1);
