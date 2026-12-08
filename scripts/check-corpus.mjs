#!/usr/bin/env node
// Checks the language-neutral golden corpora in fixtures/format/, fixtures/labels/,
// fixtures/links/ and fixtures/share/ (contract: fixtures/README.md).
// It does not parse notes: it validates the manifest and expectation files against their
// JSON Schemas, checks that every listed file exists, that no fixture file is orphaned,
// and that byte-level facts (BOM, line ending, final newline, segment lengths) match the files.
// No dependencies: a small JSON Schema subset validator is included below.
import { existsSync, readFileSync, readdirSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

const ANNOTATIONS = new Set([
  "$schema",
  "$id",
  "title",
  "description",
  "$comment",
  "examples",
  "default",
]);
const KEYWORDS = new Set([
  ...ANNOTATIONS,
  "$defs",
  "$ref",
  "type",
  "enum",
  "const",
  "pattern",
  "minLength",
  "minimum",
  "maximum",
  "minItems",
  "uniqueItems",
  "items",
  "properties",
  "required",
  "additionalProperties",
  "oneOf",
]);

function typeOf(v) {
  if (v === null) return "null";
  if (Array.isArray(v)) return "array";
  if (typeof v === "number") return Number.isInteger(v) ? "integer" : "number";
  return typeof v;
}

function typeMatches(v, t) {
  const actual = typeOf(v);
  return actual === t || (t === "number" && actual === "integer");
}

function deepEqual(a, b) {
  return JSON.stringify(a) === JSON.stringify(b);
}

function resolveRef(ref, root) {
  if (!ref.startsWith("#/")) throw new Error(`unsupported $ref ${ref} (only local #/ refs)`);
  let node = root;
  for (const part of ref.slice(2).split("/")) {
    node = node?.[part.replace(/~1/g, "/").replace(/~0/g, "~")];
    if (node === undefined) throw new Error(`unresolved $ref ${ref}`);
  }
  return node;
}

/**
 * Validates `value` against a JSON Schema (2020-12 subset). Unsupported keywords throw,
 * so a schema can never silently rely on something this validator ignores.
 * @returns {string[]} error messages with JSON paths
 */
export function validateSchema(value, schema, root = schema, path = "$") {
  if (schema === true) return [];
  if (schema === false) return [`${path}: not allowed`];
  for (const k of Object.keys(schema)) {
    if (!KEYWORDS.has(k)) throw new Error(`schema keyword "${k}" is not supported by check-corpus`);
  }
  const errors = [];
  if (schema.$ref) errors.push(...validateSchema(value, resolveRef(schema.$ref, root), root, path));
  if (schema.type !== undefined) {
    const types = Array.isArray(schema.type) ? schema.type : [schema.type];
    if (!types.some((t) => typeMatches(value, t))) {
      return [...errors, `${path}: expected ${types.join(" or ")}, got ${typeOf(value)}`];
    }
  }
  if (schema.const !== undefined && !deepEqual(value, schema.const)) {
    errors.push(`${path}: must be ${JSON.stringify(schema.const)}`);
  }
  if (schema.enum && !schema.enum.some((e) => deepEqual(e, value))) {
    errors.push(`${path}: must be one of ${JSON.stringify(schema.enum)}`);
  }
  if (typeof value === "string") {
    if (schema.pattern !== undefined && !new RegExp(schema.pattern, "u").test(value)) {
      errors.push(`${path}: ${JSON.stringify(value)} does not match ${schema.pattern}`);
    }
    if (schema.minLength !== undefined && [...value].length < schema.minLength) {
      errors.push(`${path}: shorter than ${schema.minLength}`);
    }
  }
  if (typeof value === "number" && schema.minimum !== undefined && value < schema.minimum) {
    errors.push(`${path}: below minimum ${schema.minimum}`);
  }
  if (typeof value === "number" && schema.maximum !== undefined && value > schema.maximum) {
    errors.push(`${path}: above maximum ${schema.maximum}`);
  }
  if (Array.isArray(value)) {
    if (schema.minItems !== undefined && value.length < schema.minItems) {
      errors.push(`${path}: fewer than ${schema.minItems} items`);
    }
    if (schema.uniqueItems) {
      const seen = new Set();
      value.forEach((item, i) => {
        const key = JSON.stringify(item);
        if (seen.has(key)) errors.push(`${path}[${i}]: duplicate item`);
        seen.add(key);
      });
    }
    if (schema.items !== undefined) {
      value.forEach((item, i) =>
        errors.push(...validateSchema(item, schema.items, root, `${path}[${i}]`)),
      );
    }
  }
  if (typeOf(value) === "object") {
    for (const key of schema.required ?? []) {
      if (!(key in value)) errors.push(`${path}: missing "${key}"`);
    }
    const props = schema.properties ?? {};
    for (const [key, v] of Object.entries(value)) {
      const p = `${path}.${key}`;
      if (key in props) errors.push(...validateSchema(v, props[key], root, p));
      else if (schema.additionalProperties === false) errors.push(`${p}: unknown property`);
      else if (typeof schema.additionalProperties === "object") {
        errors.push(...validateSchema(v, schema.additionalProperties, root, p));
      }
    }
  }
  if (schema.oneOf) {
    const passing = schema.oneOf.filter((s) => validateSchema(value, s, root, path).length === 0);
    if (passing.length !== 1) {
      errors.push(
        `${path}: must match exactly one of ${schema.oneOf.length} alternatives, matched ${passing.length}`,
      );
    }
  }
  return errors;
}

const utf8 = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true });
const ENDINGS = { "\r\n": "crlf", "\n": "lf", "\r": "cr" };

function readJson(file, problems, label) {
  if (!existsSync(file)) {
    problems.push(`${label}: file is missing`);
    return null;
  }
  try {
    return JSON.parse(readFileSync(file, "utf8"));
  } catch (err) {
    problems.push(`${label}: invalid JSON (${err.message})`);
    return null;
  }
}

function decode(file, problems, label) {
  if (!existsSync(file)) {
    problems.push(`${label}: file is missing`);
    return null;
  }
  try {
    return utf8.decode(readFileSync(file));
  } catch {
    problems.push(`${label}: not valid UTF-8`);
    return null;
  }
}

/** Byte-level facts of a parse fixture that can be checked without parsing Markdown or YAML. */
function checkFixtureBytes(text, fx, label, problems) {
  const bad = (msg) => problems.push(`${label}: ${msg}`);
  const bom = text.startsWith("﻿");
  if (fx.bom !== bom) bad(`bom is ${bom}, expected.json says ${fx.bom}`);
  const first = /\r\n|\n|\r/.exec(text);
  const lineEnding = first ? ENDINGS[first[0]] : "lf";
  if (fx.lineEnding !== lineEnding)
    bad(`first line ending is ${lineEnding}, expected.json says ${fx.lineEnding}`);
  const finalNewline = /[\r\n]$/.test(text);
  if (fx.finalNewline !== finalNewline)
    bad(`finalNewline is ${finalNewline}, expected.json says ${fx.finalNewline}`);
  const sg = fx.segments;
  const total = sg.bom + sg.open + sg.yaml + sg.close + sg.body;
  if (total !== text.length)
    bad(`segments sum to ${total}, file has ${text.length} UTF-16 code units`);
  if (sg.bom !== (bom ? 1 : 0)) bad(`segments.bom must be ${bom ? 1 : 0}`);
  if (fx.frontmatter === "none") {
    if (sg.open || sg.yaml || sg.close) bad("frontmatter none but open/yaml/close are not 0");
  } else {
    const open = text.slice(sg.bom, sg.bom + sg.open);
    const close = text.slice(sg.bom + sg.open + sg.yaml, sg.bom + sg.open + sg.yaml + sg.close);
    if (!/^---[ \t]*(\r\n|\n|\r)$/.test(open))
      bad(`segments.open is not a delimiter line: ${JSON.stringify(open)}`);
    if (!/^---[ \t]*(\r\n|\n|\r)?$/.test(close))
      bad(`segments.close is not a delimiter line: ${JSON.stringify(close)}`);
  }
  if (fx.frontmatter !== "valid" && fx.id !== null)
    bad("id must be null unless frontmatter is valid");
}

function listMarkdown(dir, prefix = "") {
  const out = [];
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const rel = prefix + entry.name;
    if (entry.isDirectory()) out.push(...listMarkdown(join(dir, entry.name), `${rel}/`));
    else if (entry.name.endsWith(".md") && entry.name !== "README.md") out.push(rel);
  }
  return out;
}

/**
 * Checks fixtures/format/, fixtures/labels/, fixtures/links/ and fixtures/share/ under `repoRoot`.
 * @returns {string[]} problems; empty when the corpora are consistent
 */
export function checkCorpus(repoRoot) {
  return [
    ...checkFormatCorpus(repoRoot),
    ...checkLabelsCorpus(repoRoot),
    ...checkLinksCorpus(repoRoot),
    ...checkShareCorpus(repoRoot),
  ];
}

const SHARE_ERRORS = new Set([
  "not-a-zip",
  "unsupported-zip",
  "corrupt-zip",
  "manifest-too-large",
  "invalid-manifest",
  "not-a-share-bundle",
  "newer-version",
]);
const SHARE_VERDICTS = new Set([
  "ok",
  "invalid-entry",
  "unsafe-path",
  "invalid-path",
  "duplicate-path",
  "duplicate-id",
  "orphan-attachment",
  "missing",
  "size-mismatch",
  "sha256-mismatch",
  "id-mismatch",
]);
const SHARE_ACTIONS = new Set(["import", "import-copy", "skip-identical", "skip-conflict", "skip"]);

const SHARE_AGE_ERRORS = new Set([
  "not-age",
  "corrupt",
  "work-factor-too-high",
  "no-key",
  "wrong-key",
  "invalid-key",
]);

/**
 * The optional `age` section (encrypted bundles): files exist, ids are unique, every header has a known shape,
 * every try expects `ok` (only when the case names its `plain` bundle) or a known error, and every identity is a
 * name in `ageKeys` or a literal `AGE-SECRET-KEY-…` string.
 */
function checkShareAgeCases(cases, need, ids, problems) {
  if (cases.age === undefined) return;
  if (!Array.isArray(cases.age)) {
    problems.push("share/cases.json: age must be an array");
    return;
  }
  ids("age");
  const keys = cases.ageKeys ?? {};
  for (const c of cases.age) {
    const label = `age/${c.id}`;
    need(c.file, label);
    if (c.plain !== undefined) need(c.plain, label);
    const h = c.header;
    const known =
      h?.kind === "passphrase"
        ? Number.isInteger(h.logN)
        : h?.kind === "recipients"
          ? Array.isArray(h.stanzaTypes)
          : SHARE_AGE_ERRORS.has(h?.error);
    if (!known) problems.push(`share/${label}: header has no known shape`);
    for (const t of c.tries ?? []) {
      if (t.expect === "ok") {
        if (c.plain === undefined) problems.push(`share/${label}: a try expects ok without plain`);
      } else if (!SHARE_AGE_ERRORS.has(t.expect)) {
        problems.push(`share/${label}: unknown expect ${t.expect}`);
      }
      for (const name of t.identities ?? [])
        if (!(name in keys) && !String(name).startsWith("AGE-SECRET-KEY-"))
          problems.push(`share/${label}: unknown key ${name}`);
    }
  }
}

/**
 * Checks fixtures/share/ (share bundle v1, docs/SHARE.md) without a bundle reader: every file cases.json names
 * exists and every file is named, case ids are unique per section, every pack output is also an open case, every
 * import bundle is an open case of kind `bundle`, and all errors, verdicts and actions are known codes.
 */
export function checkShareCorpus(repoRoot) {
  const base = join(repoRoot, "fixtures", "share");
  const problems = [];
  const cases = readJson(join(base, "cases.json"), problems, "share/cases.json");
  if (!cases) return problems;
  const used = new Set(["cases.json", "README.md"]);
  const need = (rel, label) => {
    if (typeof rel !== "string" || !existsSync(join(base, rel)))
      problems.push(`share/${label}: file ${String(rel)} is missing`);
    else used.add(rel);
  };
  const ids = (section) => {
    const seen = new Set();
    for (const c of cases[section] ?? []) {
      if (seen.has(c.id)) problems.push(`share: duplicate case id ${section}/${c.id}`);
      seen.add(c.id);
    }
  };
  for (const s of ["pack", "open", "synthetic", "import"]) {
    if (!Array.isArray(cases[s])) problems.push(`share/cases.json: ${s} must be an array`);
    else ids(s);
  }
  need(cases.readme, "readme");
  const opened = new Map();
  for (const c of cases.open ?? []) {
    need(c.file, `open/${c.id}`);
    opened.set(c.file, c.expect);
  }
  const checkExpect = (e, label) => {
    if (e?.status === "invalid") {
      if (!SHARE_ERRORS.has(e.error)) problems.push(`share/${label}: unknown error ${e.error}`);
    } else if (e?.status === "ok" && e.kind === "bundle") {
      for (const list of ["notes", "attachments", "vaultFiles"])
        for (const it of e[list] ?? [])
          if (!SHARE_VERDICTS.has(it.verdict))
            problems.push(`share/${label}: unknown verdict ${it.verdict}`);
    } else if (!(e?.status === "ok" && e.kind === "plain" && Array.isArray(e.files))) {
      problems.push(`share/${label}: expect has no known shape`);
    }
  };
  for (const c of cases.open ?? []) checkExpect(c.expect, `open/${c.id}`);
  for (const c of cases.synthetic ?? []) {
    checkExpect(c.expect, `synthetic/${c.id}`);
    if (!Number.isInteger(c.manifestBytes) || c.manifestBytes < 0)
      problems.push(`share/synthetic/${c.id}: manifestBytes must be a non-negative integer`);
  }
  for (const c of cases.pack ?? []) {
    const label = `pack/${c.id}`;
    for (const list of ["notes", "attachments", "vaultFiles"])
      for (const it of c.input?.[list] ?? []) need(it.source, label);
    need(c.output, label);
    if (!opened.has(c.output)) problems.push(`share/${label}: output ${c.output} has no open case`);
  }
  for (const c of cases.import ?? []) {
    const label = `import/${c.id}`;
    if (opened.get(c.bundle)?.kind !== "bundle")
      problems.push(`share/${label}: bundle ${c.bundle} is not an open case of kind bundle`);
    for (const e of c.existing ?? []) if (e.source !== undefined) need(e.source, label);
    for (const n of [...(c.expect?.notes ?? []), ...(c.expect?.attachments ?? [])])
      if (!SHARE_ACTIONS.has(n.action)) problems.push(`share/${label}: unknown action ${n.action}`);
    for (const r of c.expect?.refused ?? [])
      if (!SHARE_VERDICTS.has(r.verdict) || r.verdict === "ok")
        problems.push(`share/${label}: refused item has verdict ${r.verdict}`);
  }
  checkShareAgeCases(cases, need, ids, problems);
  for (const rel of listFiles(base, "")) {
    // qr/ is the QR frame codec corpus (its own README; scripts/qr-fixtures.test.ts runs it), not a bundle case.
    if (rel.startsWith("qr/")) continue;
    if (!used.has(rel)) problems.push(`share/${rel}: not referenced by cases.json`);
  }
  return problems;
}

const DELIMITER = /^---[ \t]*(\r\n|\n|\r|$)/;

/** The body of a note text (docs/FORMAT.md 3.1): everything after a closed frontmatter block. */
function noteBody(text) {
  const t = text.charCodeAt(0) === 0xfeff ? text.slice(1) : text;
  const open = DELIMITER.exec(t);
  if (!open || open[1] === "") return t;
  const re = /(\r\n|\n|\r)---[ \t]*(\r\n|\n|\r|$)/g;
  re.lastIndex = open[0].length - open[1].length;
  const close = re.exec(t);
  return close ? t.slice(close.index + close[0].length) : t;
}

/**
 * Checks fixtures/links/ (link convention 1, docs/FORMAT.md 6.3) without a link parser:
 * schema, files, ids, orphans, that every `raw` (of links and embeds) is the body text at its offsets, that items are
 * in body order, and that quotes point at note links marked `quote`.
 * @returns {string[]} problems
 */
export function checkLinksCorpus(repoRoot) {
  const problems = [];
  const base = join(repoRoot, "fixtures", "links");
  const schema = readJson(
    join(base, "manifest.schema.json"),
    problems,
    "links/manifest.schema.json",
  );
  const manifest = readJson(join(base, "manifest.json"), problems, "links/manifest.json");
  if (!schema || !manifest) return problems;
  const schemaErrors = validateSchema(manifest, schema).map((e) => `links/manifest.json ${e}`);
  if (schemaErrors.length) return [...problems, ...schemaErrors];

  const ids = new Set();
  const addId = (id) => {
    if (ids.has(id)) problems.push(`duplicate case id links ${id}`);
    ids.add(id);
  };
  const referenced = new Set();
  for (const c of manifest.scan) {
    const label = `links scan/${c.id}`;
    addId(`scan/${c.id}`);
    referenced.add(c.file);
    const text = decode(join(base, c.file), problems, `${label} ${c.file}`);
    if (text === null) continue;
    const body = noteBody(text);
    for (const [kind, items] of [
      ["notes", c.notes],
      ["urls", c.urls],
      ["embeds", c.embeds],
    ]) {
      let prev = -1;
      items.forEach((it, i) => {
        if (it.from <= prev) problems.push(`${label}: ${kind}[${i}] is not in body order`);
        prev = it.from;
        if (body.slice(it.from, it.to) !== it.raw)
          problems.push(`${label}: ${kind}[${i}].raw is not the body text at ${it.from}..${it.to}`);
      });
    }
    const quoted = c.notes.flatMap((n, i) => (n.quote ? [i] : []));
    const links = c.quotes.map((q) => q.link);
    if (JSON.stringify(quoted) !== JSON.stringify(links))
      problems.push(`${label}: quotes must list exactly the notes marked quote, in order`);
    c.quotes.forEach((q, i) => {
      const n = c.notes[q.link];
      if (q.to > body.length || q.from >= q.to || (n && (n.from < q.from || n.to > q.to)))
        problems.push(`${label}: quotes[${i}] range does not hold its link`);
    });
  }
  for (const w of manifest.writes) {
    addId(`writes/${w.id}`);
    if (!w.link.startsWith(`[[${w.noteId.toUpperCase()}`))
      problems.push(`links writes/${w.id}: link must start with [[ and the upper-case id`);
  }
  for (const w of manifest.embedWrites) {
    addId(`embedWrites/${w.id}`);
    if (!w.embed.startsWith("![[") || !w.embed.endsWith("]]"))
      problems.push(`links embedWrites/${w.id}: embed must be ![[...]]`);
  }
  for (const r of manifest.resolve) {
    const label = `links resolve/${r.id}`;
    addId(`resolve/${r.id}`);
    const keys = new Set(r.notes.map((x) => x.key));
    if (keys.size !== r.notes.length) problems.push(`${label}: duplicate note key`);
    const bodyOf = (key) => r.notes.find((x) => x.key === key)?.body;
    const checkAt = (what, source, from) => {
      if (!keys.has(source)) problems.push(`${label}: ${what} source ${source} is not a note`);
      else if (!bodyOf(source).startsWith("[[", from))
        problems.push(`${label}: ${what} ${source}@${from} is not at a [[`);
    };
    for (const b of r.backlinks) {
      if (!keys.has(b.key)) problems.push(`${label}: backlinks key ${b.key} is not a note`);
      for (const l of b.links) checkAt("backlink", l.source, l.from);
    }
    for (const b of r.broken) checkAt("broken", b.source, b.from);
    for (const x of r.resolve) {
      for (const k of x.keys)
        if (!keys.has(k)) problems.push(`${label}: resolve key ${k} is not a note`);
    }
  }
  for (const o of manifest.openable) addId(`openable/${o.id}`);
  const noteEmbeds = manifest.noteEmbeds;
  if (noteEmbeds) {
    for (const c of noteEmbeds.scan) {
      const label = `links noteEmbeds/scan/${c.id}`;
      addId(`noteEmbeds/scan/${c.id}`);
      for (const [kind, items] of [
        ["noteEmbeds", c.noteEmbeds],
        ["embeds", c.embeds],
      ]) {
        let prev = -1;
        items.forEach((it, i) => {
          if (it.from <= prev) problems.push(`${label}: ${kind}[${i}] is not in body order`);
          prev = it.from;
          if (c.body.slice(it.from, it.to) !== it.raw)
            problems.push(
              `${label}: ${kind}[${i}].raw is not the body text at ${it.from}..${it.to}`,
            );
          if (!it.raw.startsWith("![[")) problems.push(`${label}: ${kind}[${i}] is not at a ![[`);
        });
      }
    }
    for (const w of noteEmbeds.attachmentWrites) {
      addId(`noteEmbeds/attachmentWrites/${w.id}`);
      if (!w.embed.startsWith("![[") || !w.embed.endsWith("]]"))
        problems.push(`links noteEmbeds/attachmentWrites/${w.id}: embed must be ![[...]]`);
    }
    for (const t of noteEmbeds.titles) addId(`noteEmbeds/titles/${t.id}`);
    for (const f of noteEmbeds.flatten) {
      const label = `links noteEmbeds/flatten/${f.id}`;
      addId(`noteEmbeds/flatten/${f.id}`);
      const keys = new Set(f.notes.map((n) => n.key));
      if (keys.size !== f.notes.length) problems.push(`${label}: duplicate note key`);
      if (!keys.has(f.root)) problems.push(`${label}: root ${f.root} is not a note`);
    }
  }
  for (const rel of listMarkdown(base)) {
    if (!referenced.has(rel)) problems.push(`links/${rel}: not referenced by any case`);
  }
  return problems;
}

function listFiles(dir, ext, prefix = "") {
  const out = [];
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const rel = prefix + entry.name;
    if (entry.isDirectory()) out.push(...listFiles(join(dir, entry.name), ext, `${rel}/`));
    else if (entry.name.endsWith(ext)) out.push(rel);
  }
  return out;
}

/** Readers refuse a value inside more than this many nested arrays and objects (FORMAT.md 5.4). */
const LABELS_MAX_DEPTH = 256;

/** How many arrays and objects the most deeply nested value of `v` lies inside. */
function jsonDepth(v, depth = 0) {
  if (v === null || typeof v !== "object") return depth;
  let max = depth;
  for (const x of Object.values(v)) max = Math.max(max, jsonDepth(x, depth + 1));
  return max;
}

/** Whether a labels file reader accepts `text` as JSON: `JSON.parse` plus the depth limit. */
function parsesAsJson(text) {
  try {
    const value = JSON.parse(text.startsWith("\uFEFF") ? text.slice(1) : text);
    return jsonDepth(value) <= LABELS_MAX_DEPTH;
  } catch {
    return false;
  }
}

/**
 * Checks fixtures/labels/ (`.postapad/labels.json` cases, docs/FORMAT.md 5.4) without a labels
 * reader: schemas, files, ids, orphans, and that JSON syntax agrees with each expected status.
 * @returns {string[]} problems
 */
export function checkLabelsCorpus(repoRoot) {
  const problems = [];
  const base = join(repoRoot, "fixtures", "labels");
  const manifestSchema = readJson(
    join(base, "manifest.schema.json"),
    problems,
    "labels/manifest.schema.json",
  );
  const fileSchema = readJson(
    join(base, "labels.schema.json"),
    problems,
    "labels/labels.schema.json",
  );
  const manifest = readJson(join(base, "manifest.json"), problems, "labels/manifest.json");
  if (!manifestSchema || !fileSchema || !manifest) return problems;
  const schemaErrors = validateSchema(manifest, manifestSchema).map(
    (e) => `labels/manifest.json ${e}`,
  );
  if (schemaErrors.length) return [...problems, ...schemaErrors];

  const ids = new Set();
  const addId = (id) => {
    if (ids.has(id)) problems.push(`duplicate case id labels ${id}`);
    ids.add(id);
  };
  const referenced = new Set(["manifest.json", "manifest.schema.json", "labels.schema.json"]);
  /** file -> { status, conforms } */
  const inputs = new Map();
  for (const c of manifest.parse) {
    const label = `labels parse/${c.id}`;
    addId(`parse/${c.id}`);
    referenced.add(c.file);
    const text = decode(join(base, c.file), problems, `${label} ${c.file}`);
    if (text === null) continue;
    const isJson = parsesAsJson(text);
    if (c.status === "invalid") {
      if (c.error === undefined) problems.push(`${label}: status invalid needs an error`);
      if (c.entries !== undefined || c.resolved !== undefined)
        problems.push(`${label}: an invalid case has no entries or resolved labels`);
      if (c.error === "invalid-json" && isJson)
        problems.push(`${label}: error invalid-json but the file is JSON`);
      if (c.error !== "invalid-json" && !isJson)
        problems.push(`${label}: error ${c.error} but the file is not JSON`);
    } else {
      if (c.error !== undefined) problems.push(`${label}: only invalid cases have an error`);
      if (c.entries === undefined || c.resolved === undefined)
        problems.push(`${label}: needs entries and resolved`);
      if (!isJson) problems.push(`${label}: status ${c.status} but the file is not JSON`);
    }
    const conforms =
      isJson &&
      validateSchema(JSON.parse(text.replace(/^\uFEFF/, "")), fileSchema).length === 0 &&
      c.status === "valid";
    inputs.set(c.file, { status: c.status, conforms });
  }
  for (const w of manifest.writes) {
    const label = `labels writes/${w.id}`;
    addId(`writes/${w.id}`);
    const input = w.input === null ? null : inputs.get(w.input);
    if (w.input !== null && !input) problems.push(`${label}: input ${w.input} is not a parse case`);
    if ((w.output === undefined) === (w.error === undefined))
      problems.push(`${label}: needs exactly one of output and error`);
    if (w.error === "read-only" && input && input.status === "valid")
      problems.push(`${label}: error read-only but the input is valid`);
    if (w.output !== undefined && w.input !== null && input && input.status !== "valid")
      problems.push(`${label}: only a valid input can be rewritten`);
    w.labels.forEach((l, i) => {
      if (l.from !== undefined && w.input === null)
        problems.push(`${label}: labels[${i}].from needs an input`);
      if (l.slot !== null && (l.slot < 1 || l.slot > 9))
        problems.push(`${label}: labels[${i}].slot must be 1..9 or null`);
    });
    if (w.output === undefined) continue;
    referenced.add(w.output);
    const text = decode(join(base, w.output), problems, `${label} output ${w.output}`);
    if (text === null) continue;
    if (!parsesAsJson(text)) {
      problems.push(`${label}: output is not JSON`);
      continue;
    }
    // A writer starting from nothing or from a conforming file must produce a conforming file.
    if (w.input === null || input?.conforms) {
      const errs = validateSchema(JSON.parse(text.replace(/^\uFEFF/, "")), fileSchema);
      for (const e of errs)
        problems.push(`${label}: output does not match labels.schema.json: ${e}`);
    }
  }
  for (const rel of listFiles(base, ".json")) {
    if (!referenced.has(rel)) problems.push(`labels/${rel}: not referenced by any case`);
  }
  return problems;
}

function checkFormatCorpus(repoRoot) {
  const problems = [];
  const base = join(repoRoot, "fixtures", "format");
  const manifestSchema = readJson(
    join(base, "manifest.schema.json"),
    problems,
    "manifest.schema.json",
  );
  const expectedSchema = readJson(
    join(base, "expected.schema.json"),
    problems,
    "expected.schema.json",
  );
  const manifest = readJson(join(base, "manifest.json"), problems, "manifest.json");
  if (!manifestSchema || !expectedSchema || !manifest) return problems;

  const schemaErrors = validateSchema(manifest, manifestSchema).map((e) => `manifest.json ${e}`);
  if (schemaErrors.length) return [...problems, ...schemaErrors];

  const caseIds = new Set();
  const addId = (id) => {
    if (caseIds.has(id)) problems.push(`duplicate case id ${id}`);
    caseIds.add(id);
  };

  /** path relative to fixtures/format -> fixture expectation */
  const parseCases = new Map();
  let labelSet = null;
  for (const expFile of manifest.parse) {
    const exp = readJson(join(base, expFile), problems, expFile);
    if (!exp) continue;
    const errs = validateSchema(exp, expectedSchema).map((e) => `${expFile} ${e}`);
    if (errs.length) {
      problems.push(...errs);
      continue;
    }
    if (labelSet === null) labelSet = exp.labelSet;
    else if (JSON.stringify(labelSet) !== JSON.stringify(exp.labelSet)) {
      problems.push(`${expFile}: labelSet differs from ${manifest.parse[0]}`);
    }
    const dir = expFile.includes("/") ? expFile.slice(0, expFile.lastIndexOf("/") + 1) : "";
    for (const fx of exp.fixtures) {
      const rel = dir + fx.file;
      addId(`parse/${rel.slice(0, -3)}`);
      parseCases.set(rel, fx);
      const text = decode(join(base, rel), problems, rel);
      if (text !== null) checkFixtureBytes(text, fx, rel, problems);
    }
  }

  const referenced = new Set(parseCases.keys());
  const requireParseCase = (rel, label) => {
    const fx = parseCases.get(rel);
    if (!fx)
      problems.push(`${label}: input ${rel} is not a parse case (add it to an expected.json)`);
    return fx;
  };

  for (const ed of manifest.edits) {
    const label = `edits/${ed.id}`;
    addId(label);
    const creates = ed.ops.filter((o) => o.op === "create").length;
    if (ed.input === null) {
      if (creates !== 1 || ed.ops.length !== 1)
        problems.push(`${label}: input null requires exactly one create op`);
    } else if (creates) {
      problems.push(`${label}: create op needs input null`);
    }
    const fx = ed.input === null ? undefined : requireParseCase(ed.input, label);
    if (ed.output !== undefined) {
      referenced.add(ed.output);
      decode(join(base, ed.output), problems, `${label} output ${ed.output}`);
    }
    if (fx) {
      for (const op of ed.ops) {
        const list =
          op.op === "toggleCheckbox" ? fx.checkboxes : /Label$/.test(op.op) ? fx.labels : undefined;
        if (list && op.index >= list.length)
          problems.push(`${label}: ${op.op} index ${op.index} out of range`);
      }
      if (ed.error === "unsupported-version" && fx.readOnly !== "unsupported-version") {
        problems.push(`${label}: error unsupported-version but the input is not read-only`);
      }
      if (ed.error === "invalid-frontmatter" && fx.frontmatter !== "invalid") {
        problems.push(
          `${label}: error invalid-frontmatter but the input frontmatter is ${fx.frontmatter}`,
        );
      }
      if (ed.error === "invalid-id" && !fx.invalidKeys.includes("id")) {
        problems.push(`${label}: error invalid-id but id is not an invalid key of the input`);
      }
    }
  }

  for (const sc of manifest.yamlScalars) addId(`yamlScalars/${sc.id}`);
  for (const sz of manifest.sanitize) addId(`sanitize/${sz.id}`);
  for (const fn of manifest.filenames) {
    const label = `filenames/${fn.id}`;
    addId(label);
    if (fn.input === undefined) continue;
    const fx = requireParseCase(fn.input, label);
    if (
      fx &&
      (fn.strategy === "id" || fn.strategy === "title-id" || fn.strategy === "date-title") &&
      fx.id === null
    ) {
      problems.push(`${label}: strategy ${fn.strategy} needs an adopted input`);
    }
  }
  for (const co of manifest.collisions) addId(`collisions/${co.id}`);

  const stamps = manifest.stamps;
  if (stamps) {
    for (const rd of stamps.reads) {
      const label = `stamps/reads/${rd.id}`;
      addId(label);
      const fx = requireParseCase(rd.input, label);
      if (fx) {
        if (fx.checkboxes && rd.checkboxes.length !== fx.checkboxes.length)
          problems.push(
            `${label}: checkboxes do not match the ${fx.checkboxes?.length} of the input`,
          );
        if (fx.labels && rd.labels.length !== fx.labels.length)
          problems.push(`${label}: labels do not match the ${fx.labels?.length} of the input`);
      }
    }
    for (const ed of stamps.edits) {
      const label = `stamps/edits/${ed.id}`;
      addId(label);
      const fx = requireParseCase(ed.input, label);
      requireParseCase(ed.output, label);
      if (fx) {
        for (const op of ed.ops) {
          const list = op.op === "toggleCheckbox" ? fx.checkboxes : fx.labels;
          if (ed.ops.length === 1 && list && op.index >= list.length)
            problems.push(`${label}: ${op.op} index ${op.index} out of range`);
        }
      }
    }
    for (const ti of stamps.titles) addId(`stamps/titles/${ti.id}`);
  }

  const dates = manifest.dates;
  if (dates) {
    const linesOf = (body) => body.split(/\r\n|\n|\r/);
    for (const rd of dates.reads) {
      const label = `dates/reads/${rd.id}`;
      addId(label);
      const lines = linesOf(rd.body);
      let prev = -1;
      for (const l of rd.lines) {
        if (l.line <= prev) problems.push(`${label}: line ${l.line} is not in order`);
        prev = l.line;
        if (l.line >= lines.length) {
          problems.push(`${label}: line ${l.line} out of range`);
          continue;
        }
        if (l.start === null && l.due === null)
          problems.push(`${label}: line ${l.line} lists neither start nor due`);
        for (const [sign, time] of [
          ["\u{1F6EB}", l.start],
          ["\u{1F4C5}", l.due],
        ]) {
          if (time !== null && !(lines[l.line].includes(sign) && lines[l.line].includes(time)))
            problems.push(`${label}: line ${l.line} has no ${sign} ${time}`);
        }
      }
    }
    for (const k of dates.keys) {
      addId(`dates/keys/${k.id}`);
      if (!k.text.startsWith("---")) problems.push(`dates/keys/${k.id}: text has no frontmatter`);
    }
    for (const k of dates.keyEdits) {
      addId(`dates/keyEdits/${k.id}`);
      if (!k.text.startsWith("---"))
        problems.push(`dates/keyEdits/${k.id}: text has no frontmatter`);
    }
    for (const ed of dates.edits) {
      const label = `dates/edits/${ed.id}`;
      addId(label);
      const count = linesOf(ed.body).length;
      for (const op of ed.ops) {
        if (op.op === "toggleCheckbox") {
          if (op.index === undefined || op.line !== undefined || op.time !== undefined)
            problems.push(`${label}: toggleCheckbox takes index (and at, doneAt) only`);
        } else if (op.line === undefined || !("time" in op) || op.index !== undefined) {
          problems.push(`${label}: ${op.op} takes line and time only`);
        } else if (op.line >= count) {
          problems.push(`${label}: ${op.op} line ${op.line} out of range`);
        }
      }
    }
    for (const ti of dates.titles) addId(`dates/titles/${ti.id}`);
  }

  for (const rel of listMarkdown(base)) {
    if (!referenced.has(rel))
      problems.push(`${rel}: not referenced by any parse case or edit output`);
  }
  return problems;
}

const isMain = process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href;
if (isMain) {
  const repoRoot = resolve(dirname(fileURLToPath(import.meta.url)), "..");
  const problems = checkCorpus(repoRoot);
  if (problems.length) {
    console.error(`corpus:check found ${problems.length} problem(s):`);
    for (const p of problems) console.error(`  - ${p}`);
    process.exit(1);
  }
  console.log(
    "corpus:check: fixtures/format, fixtures/labels, fixtures/links and fixtures/share are consistent.",
  );
}
