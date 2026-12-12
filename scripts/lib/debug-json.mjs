// TypeScript side of the cross-language debug JSON (see crates/postapad-cli/src/debug.rs).
// Produces exactly the shape `postapad debug parse|edit|batch` prints: compact JSON, object keys
// sorted, offsets in UTF-16 code units, absent optional values omitted.
// The core is TypeScript source with extensionless imports, so it is bundled in memory with
// esbuild (already installed as a dependency of vite/vitest) and imported from a data URL.
import { createRequire } from "node:module";
import { fileURLToPath } from "node:url";

const require = createRequire(import.meta.url);
const CORE_ENTRY = fileURLToPath(new URL("../../packages/core/src/index.ts", import.meta.url));

let corePromise;

/** Loads `@postapad/core` (once per process). */
export function loadCore() {
  corePromise ??= (async () => {
    const esbuild = require("esbuild");
    const out = esbuild.buildSync({
      entryPoints: [CORE_ENTRY],
      bundle: true,
      format: "esm",
      platform: "node",
      target: "node20",
      write: false,
      logLevel: "silent",
    });
    const code = out.outputFiles[0].text;
    return import(`data:text/javascript;base64,${Buffer.from(code).toString("base64")}`);
  })();
  return corePromise;
}

const EOL_NAMES = { "\n": "lf", "\r\n": "crlf", "\r": "cr" };
const eolName = (e) => EOL_NAMES[e] ?? "other";

/**
 * Stable JSON: sorted keys, `undefined` members dropped. An unpaired surrogate (possible only in
 * a UTF-16 string; a Rust string cannot hold one) is written as U+FFFD, as FORMAT.md 3.4 does
 * for writers.
 */
export function canonical(value) {
  const norm = (v) => {
    if (Array.isArray(v)) return v.map(norm);
    if (typeof v === "string") return v.toWellFormed();
    if (v !== null && typeof v === "object") {
      const o = {};
      for (const k of Object.keys(v).sort()) if (v[k] !== undefined) o[k] = norm(v[k]);
      return o;
    }
    return v;
  };
  return JSON.stringify(norm(value));
}

/** The parse report of `text` (an object; `canonical` turns it into the shared line). */
export async function parseReport(text, labels = []) {
  const core = await loadCore();
  const note = core.parseNote(text);
  const src = note.source;
  const fm = src.frontmatter;
  const k = note.metadata.known;
  const known = {};
  for (const key of [
    "id",
    "created",
    "updated",
    "title",
    "topics",
    "labels",
    "start",
    "due",
    "color",
    "shape",
    "code",
    "pinned",
    "archived",
    "overview",
    "source",
    "ai-chat",
    "postapad",
  ]) {
    if (k[key] !== undefined) known[key] = k[key];
  }
  const links = core.findLinks(src.body);
  return {
    bom: src.bom !== "",
    checkboxes: core.findCheckboxes(src.body).map((c) => ({
      line: c.line,
      from: c.from,
      offset: c.offset,
      checked: c.checked,
      text: c.text,
      resolvedAt: c.resolvedAt,
    })),
    dates: core.isCodeNote(note.metadata.known)
      ? []
      : core.findDatedItems(src.body, labels).map((i) => ({
          checkbox: i.checkbox,
          doneAt: i.doneAt,
          due: i.due
            ? { from: i.due.from, to: i.due.to, time: i.due.time, valid: i.due.valid }
            : null,
          from: i.from,
          kind: i.kind,
          labels: i.labels,
          line: i.line,
          start: i.start
            ? { from: i.start.from, to: i.start.to, time: i.start.time, valid: i.start.valid }
            : null,
          status: i.status,
          text: i.text,
          to: i.to,
        })),
    displayTitle: core.displayTitle(note),
    entries: note.entries.map((e) => ({
      key: e.key,
      keyRaw: e.keyRaw,
      lineCount: e.lineCount,
      from: e.from,
      to: e.to,
      eol: eolName(e.eol),
    })),
    finalNewline: note.finalNewline,
    frontmatter: note.metadata.state,
    id: note.id,
    invalidKeys: [...note.metadata.invalidKeys],
    known,
    localLabels: core.noteLocalLabels(k),
    // The note's label set: the vault's plus its local labels (FORMAT.md 6.2).
    labels: core.findLabelMatches(src.body, core.noteLabelSet(k, labels)).map((l) => ({
      name: l.name,
      resolved: l.resolved,
      resolvedAt: l.resolvedAt,
      from: l.from,
      to: l.to,
      wrap: l.wrap ? { from: l.wrap.from, to: l.wrap.to } : undefined,
    })),
    lineEnding: eolName(note.lineEnding),
    links: {
      embeds: links.embeds.map((e) => ({ from: e.from, to: e.to, name: e.name, block: e.block })),
      noteEmbeds: links.noteEmbeds.map((e) => ({
        from: e.from,
        to: e.to,
        id: e.id,
        anchor: e.anchor,
        text: e.text,
        block: e.block,
      })),
      notes: links.notes.map((n) => ({
        from: n.from,
        to: n.to,
        target: n.target,
        anchor: n.anchor,
        text: n.text,
        quote: n.quote,
      })),
      quotes: links.quotes.map((q) => ({ link: q.link, from: q.from, to: q.to, text: q.text })),
      urls: links.urls.map((u) => ({
        from: u.from,
        to: u.to,
        kind: u.kind,
        href: u.href,
        url: u.url,
        image: u.image,
        openable: u.openable,
      })),
    },
    readOnly: note.readOnly,
    roundTrip: core.serializeNote(src) === text,
    segments: {
      bom: src.bom.length,
      open: fm ? fm.open.length : 0,
      yaml: fm ? fm.yaml.length : 0,
      close: fm ? fm.close.length : 0,
      body: src.body.length,
    },
    unknownKeys: [...note.metadata.unknownKeys],
  };
}

/** Applies one edit request `{ text, labels, op }`; same ops as the corpus manifest. */
export async function editReport(req) {
  const core = await loadCore();
  const op = req.op ?? {};
  const text = req.text ?? "";
  const labels = req.labels ?? [];
  const index = Number.isInteger(op.index) && op.index >= 0 ? op.index : 0;
  const keyOf = () => {
    if (!core.NOTE_KEYS.includes(op.key)) throw new BadRequest(`unknown key ${op.key}`);
    return op.key;
  };
  try {
    let next;
    switch (op.op) {
      case "toggleCheckbox":
        next = core.toggleNoteCheckbox(text, index, op.at, labels);
        break;
      case "setDue":
      case "setStart":
        next = core.setNoteLineDate(
          text,
          Number.isInteger(op.line) && op.line >= 0 ? op.line : 0,
          op.op === "setDue" ? "due" : "start",
          op.time ?? null,
          labels,
        );
        break;
      case "resolveLabel":
        next = core.resolveNoteLabel(text, labels, index, op.at);
        break;
      case "unresolveLabel":
        next = core.unresolveNoteLabel(text, labels, index);
        break;
      case "renameLabel":
        next = core.renameNoteLabel(text, op.from, op.to).text;
        break;
      case "create":
        for (const key of Object.keys(op.meta ?? {})) {
          if (!core.NOTE_KEYS.includes(key)) throw new BadRequest(`unknown key ${key}`);
        }
        next = core.createNoteText(op.meta, op.body);
        break;
      case "adopt":
        next = core.adoptNote(text, { id: op.id, created: op.created, updated: op.updated });
        break;
      case "set":
        next = core.setMetadataValue(text, keyOf(), op.value);
        break;
      case "remove":
        next = core.removeMetadataKey(text, keyOf());
        break;
      default:
        throw new BadRequest(`unknown op ${op.op}`);
    }
    return { ok: true, text: next };
  } catch (e) {
    if (e instanceof BadRequest) return { error: e.message };
    if (e instanceof core.MetadataEditError) return { ok: false, reason: e.reason };
    return { ok: false, reason: `exception: ${e?.name}: ${e?.message}` };
  }
}

class BadRequest extends Error {}

/**
 * `.postapad/labels.json` report for `{ text, write? }`: how the file reads and, per write list,
 * the bytes a write produces. A write item is `{ from, keep: true }` (continue entry `from`
 * unchanged) or `{ name, color, slot, from? }`.
 */
export async function labelsReport(req) {
  const core = await loadCore();
  const text = req.text ?? "";
  const r = core.parseLabelsFile(text);
  const out = { status: r.status };
  let entries = [];
  if (r.status === "invalid") out.error = r.error;
  else {
    entries = r.entries;
    out.entries = r.entries;
    out.resolved = core
      .resolveLabels(r.entries)
      .map(({ name, color, slot, index }) => ({ name, color, slot, index }));
  }
  out.writes = (req.write ?? []).map((list) => {
    const labels = list.map((l) => {
      if (!l.keep) return l;
      const e = entries[l.from];
      return {
        name: (e?.name ?? "x").toWellFormed(),
        color: e?.color?.toWellFormed() ?? null,
        slot: e?.slot ?? null,
        from: l.from,
      };
    });
    try {
      return { ok: true, text: core.writeLabelsFile(text, labels) };
    } catch (e) {
      if (e instanceof core.LabelsFileWriteError) return { ok: false, reason: e.code };
      return { ok: false, reason: `exception: ${e?.name}: ${e?.message}` };
    }
  });
  return out;
}

/**
 * File name report for `{ title, max, strategy, id, created, name, existing, own }`: the byte cut
 * of `title` at `max` bytes, its sanitized stem and collision key, the file name for `strategy`,
 * and `name` after collision resolution against `existing` (FORMAT.md 5.3).
 */
export async function nameReport(req) {
  const core = await loadCore();
  return {
    cut: core.cutToBytes(req.title, req.max),
    stem: core.sanitizeTitle(req.title),
    key: core.collisionKey(req.title),
    file: core.fileNameFor(
      { title: req.title, id: req.id, created: req.created ?? null },
      req.strategy,
    ),
    resolved: core.resolveCollision(req.name, req.existing ?? [], req.own ?? null),
  };
}

/**
 * Link writing report for `{ id, text, anchor, table, title, quoted, eol, url, embedName }`: the
 * id link, the quote, whether `url` may be opened and the embed of `embedName` (FORMAT.md 6.3.2,
 * 6.3.3, 6.3.6, 6.5). `null` when `id` is not a ULID, or the embed name would not read back.
 */
export async function linkReport(req) {
  const core = await loadCore();
  const orNull = (f) => {
    try {
      return f();
    } catch (e) {
      if (e instanceof RangeError) return null;
      throw e;
    }
  };
  return {
    link: orNull(() =>
      core.formatNoteLink(req.id, {
        text: req.text,
        anchor: req.anchor,
        table: req.table === true,
      }),
    ),
    quote: orNull(() =>
      core.formatQuote(req.id, req.title ?? null, req.quoted ?? "", req.eol ?? "\n"),
    ),
    openable: core.isOpenableUrl(req.url ?? ""),
    embed: orNull(() => core.formatEmbed(req.embedName ?? "")),
  };
}

/**
 * Backlink index report for `{ notes: [{ key, id, title, trashed, body }], targets }`: how each
 * target resolves, the backlinks of every note (source and UTF-16 offset) and the broken links
 * (FORMAT.md 6.3.4-6.3.5).
 */
export async function backlinksReport(req) {
  const core = await loadCore();
  const ix = core.createBacklinkIndex(
    req.notes.map((n) => ({
      key: n.key,
      id: n.id,
      title: n.title,
      trashed: n.trashed,
      links: core.findLinks(n.body).notes,
      embeds: core.findLinks(n.body).noteEmbeds,
    })),
  );
  const pos = (b) => ({ source: b.source, from: b.link.from });
  return {
    size: ix.size,
    resolve: req.targets.map((t) => ix.resolve(t)),
    backlinks: req.notes.map((n) => ix.backlinks(n.key).map(pos)),
    broken: ix.broken().map((b) => ({ ...pos(b), state: b.state })),
  };
}

/**
 * Flattening report for `{ notes: [{ key, id, trashed, code, body }], root }` (FORMAT.md 6.6): the
 * flattened text, the number of expanded embeds and the reasons of the embeds that stayed links.
 */
export async function flattenReport(req) {
  const core = await loadCore();
  const vault = core.createFlattenVault(req.notes);
  const r = core.flattenNote(req.root, vault);
  return {
    text: r.text,
    expanded: r.expanded,
    skipped: r.skipped.map((s) => ({ note: s.note, reason: s.reason })),
  };
}

/** One batch request (same protocol as `postapad debug batch`). */
export async function runRequest(req) {
  if (req.cmd === "parse") return parseReport(req.text, req.labels ?? []);
  if (req.cmd === "edit") return editReport(req);
  if (req.cmd === "labels") return labelsReport(req);
  if (req.cmd === "name") return nameReport(req);
  if (req.cmd === "link") return linkReport(req);
  if (req.cmd === "backlinks") return backlinksReport(req);
  if (req.cmd === "flatten") return flattenReport(req);
  return { error: `unknown cmd ${req.cmd}` };
}
