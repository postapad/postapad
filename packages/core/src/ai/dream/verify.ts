// Dream verification: the safety core. A model answer becomes a proposal only when every claim in it is checked by
// code against the notes that were sent and their current text; anything unchecked is dropped with a reason. The
// change a proposal makes is computed here (link position, merged lines, tidy span, insert text), never taken
// verbatim from the model, and `planDreamAccept` re-checks that nothing changed before it turns into text edits.
import { findLabels } from "../../content/labels";
import { isUlid } from "../../format/ulid";
import { formatNoteLink, isOpenableUrl } from "../../links/syntax";
import { extractJson } from "../skill-run";
import { labelEdits, linkEdits, protectedRanges, textHash } from "../suggestion";
import type { AiTextEdit } from "../types";
import { dreamCountExact, findDreamQuote } from "./quote";
import { dreamFingerprint, dreamScore } from "./score";
import type {
  DreamAction,
  DreamActionName,
  DreamAnswer,
  DreamCandidateKind,
  DreamChange,
  DreamCurrentNote,
  DreamDropReason,
  DreamEvidence,
  DreamNote,
  DreamProposal,
  DreamRequest,
  DreamSentNote,
  DreamSource,
  DreamSpan,
  DreamVerdict,
  DreamVerifiedSource,
  DreamVerifyContext,
} from "./types";

/** Actions allowed per candidate kind (`add` additionally needs the run's "new information" checkbox). */
export const DREAM_ACTIONS: Record<DreamCandidateKind, readonly DreamActionName[]> = {
  duplicate: ["merge", "link", "add"],
  related: ["link", "add"],
  unfinished: ["remind"],
  orphan: ["link", "label", "group", "tidy", "add"],
};

/** The actions a request may answer with (what the prompt lists). */
export function dreamAllowedActions(
  request: Pick<DreamRequest, "candidate" | "allowAdditions">,
): DreamActionName[] {
  return DREAM_ACTIONS[request.candidate.kind].filter((a) => a !== "add" || request.allowAdditions);
}

/** Limits of what an answer may contain. */
export const DREAM_LIMITS = {
  evidence: 5,
  sources: 3,
  why: 300,
  tidy: 4000,
  addText: 600,
  /** A note-source quote or a web quote must be at least this long (normalized). */
  sourceQuote: 8,
  /** Share of the added text's letter/digit bigrams that must occur in the source quotes. */
  addSupport: 0.6,
} as const;

// ---------------------------------------------------------------------------------------------------------------
// Parsing

class Drop extends Error {
  constructor(
    readonly reason: DreamDropReason,
    detail: string,
  ) {
    super(detail);
  }
}

const drop = (reason: DreamDropReason, detail: string): never => {
  throw new Drop(reason, detail);
};

const ACTION_NAMES: readonly DreamActionName[] = [
  "link",
  "merge",
  "label",
  "group",
  "tidy",
  "remind",
  "add",
];

function str(o: Record<string, unknown>, key: string): string {
  const v = o[key];
  return typeof v === "string" ? v : drop("malformed", `"${key}" is not a string`);
}

function parseEvidence(v: unknown): DreamEvidence[] {
  if (v === undefined || v === null) return [];
  if (!Array.isArray(v)) return drop("malformed", '"evidence" is not a list');
  return v.slice(0, DREAM_LIMITS.evidence).map((e: unknown) => {
    if (typeof e !== "object" || e === null)
      return drop("malformed", "an evidence entry is not an object");
    const o = e as Record<string, unknown>;
    return { note: str(o, "note"), quote: str(o, "quote") };
  });
}

function parseSources(v: unknown): DreamSource[] {
  if (v === undefined || v === null) return [];
  if (!Array.isArray(v)) return drop("malformed", '"sources" is not a list');
  return v.slice(0, DREAM_LIMITS.sources).map((s: unknown): DreamSource => {
    if (typeof s !== "object" || s === null) return drop("malformed", "a source is not an object");
    const o = s as Record<string, unknown>;
    const web = o.web ?? o.url;
    if (typeof web === "string") return { kind: "web", url: web.trim(), quote: str(o, "quote") };
    return { kind: "note", note: str(o, "note"), quote: str(o, "quote") };
  });
}

function parseAction(o: Record<string, unknown>, action: DreamActionName): DreamAction {
  switch (action) {
    case "link":
      return { action, from: str(o, "from"), to: str(o, "to"), anchor: str(o, "anchor") };
    case "merge":
      return { action, into: str(o, "into"), from: str(o, "from") };
    case "label":
      return { action, note: str(o, "note"), label: str(o, "label") };
    case "group":
      return { action, note: str(o, "note"), group: str(o, "group") };
    case "tidy":
      return { action, note: str(o, "note"), old: str(o, "old"), new: str(o, "new") };
    case "remind":
      return { action, note: str(o, "note"), item: str(o, "item") };
    case "add": {
      const after = o.after;
      if (after !== undefined && after !== null && typeof after !== "string")
        return drop("malformed", '"after" is not a string or null');
      const a = typeof after === "string" && after.trim() !== "" ? after : null;
      return {
        action,
        note: str(o, "note"),
        after: a,
        text: str(o, "text"),
        sources: parseSources(o.sources),
      };
    }
  }
}

/** Parses a model answer. Throws a drop (`malformed`, `action-not-allowed`) on anything that is not the contract. */
function parseAnswer(text: string): DreamAnswer {
  let raw: unknown;
  try {
    raw = extractJson(text);
  } catch {
    return drop("malformed", "the answer is not a JSON object");
  }
  const o = raw as Record<string, unknown>;
  const action = o.action ?? o.kind;
  if (action === "none") return { action: "none" };
  if (typeof action !== "string") return drop("malformed", '"action" is missing');
  if (!(ACTION_NAMES as readonly string[]).includes(action))
    return drop("action-not-allowed", `unknown action "${action.slice(0, 40)}"`);
  const why =
    typeof o.why === "string" ? o.why.replace(/\s+/gu, " ").trim().slice(0, DREAM_LIMITS.why) : "";
  return { ...parseAction(o, action as DreamActionName), evidence: parseEvidence(o.evidence), why };
}

/** Parses a model answer without verifying it; null when it is not a valid answer. For logs and tests. */
export function parseDreamAnswer(text: string): DreamAnswer | null {
  try {
    return parseAnswer(text);
  } catch (e) {
    if (e instanceof Drop) return null;
    throw e;
  }
}

// ---------------------------------------------------------------------------------------------------------------
// Checks

interface Ctx {
  req: DreamRequest;
  sent: Map<string, DreamSentNote>;
  current: DreamCurrentNote;
  cache: Map<string, DreamNote>;
}

const idKey = (id: string): string => id.trim().toUpperCase();

/** The note a model id refers to: in the candidate and in the request, and still live. Returns its current state. */
function note(c: Ctx, id: string): DreamNote & { sentText: string } {
  const key = idKey(id);
  const sent = c.sent.get(key);
  if (sent === undefined)
    return drop("unknown-note", `note ${id.slice(0, 40)} was not in the request`);
  let cur = c.cache.get(key);
  if (cur === undefined) {
    const got = c.current(sent.id);
    if (got === null) return drop("note-gone", `note ${sent.id} is gone or in the trash`);
    cur = got;
    c.cache.set(key, cur);
  }
  return { ...cur, sentText: sent.text };
}

/** A quote that is in the note as sent and in its current body; the span is in the current body. */
function span(c: Ctx, noteId: string, quote: string, minLength?: number): DreamSpan {
  const n = note(c, noteId);
  if (findDreamQuote(n.sentText, quote, minLength) === null)
    return drop("quote-not-found", `a quote is not in note ${n.id} as sent`);
  const m = findDreamQuote(n.body, quote, minLength);
  if (m === null)
    return drop("quote-not-found", `a quote is not in the current text of note ${n.id}`);
  return { noteId: n.id, quote: n.body.slice(m.from, m.to), from: m.from, to: m.to };
}

/** Words for the tidy check: letter/number runs, inner `.,:'-/+%` kept (`5.0`, `don't`, `e-mail`). NFC. */
function words(s: string): string[] {
  return s.normalize("NFC").match(/[\p{L}\p{N}\p{M}]+(?:[.,:'’\-/+%][\p{L}\p{N}\p{M}]+)*/gu) ?? [];
}

/** Characters a formatting-only rewrite may add, drop or move (emphasis, headings, quotes, lists, tables, code). */
const TIDY_FREE = new Set(["*", "_", "#", ">", "-", "+", "|", ":", "=", "`"]);

/** Multiset of the meaningful non-word characters (brackets, parentheses, `~`, `!`, punctuation…), sorted. */
function marks(s: string): string {
  const out: string[] = [];
  for (const ch of s.normalize("NFC").replace(/[\p{L}\p{N}\p{M}\s]+/gu, ""))
    if (!TIDY_FREE.has(ch)) out.push(ch);
  return out.sort().join("");
}

const lineBreakOf = (body: string): string => /\r\n|\r|\n/.exec(body)?.[0] ?? "\n";

/** Offset of the end of the line holding `pos` (before its line break). */
function lineEnd(body: string, pos: number): number {
  const m = /\r\n|\r|\n/.exec(body.slice(pos));
  return m ? pos + m.index : body.length;
}

/** The text to insert so that `line` becomes a new line right after offset `at` (a line end or the body end). */
function newLineInsert(body: string, at: number, line: string): string {
  const eol = lineBreakOf(body);
  if (body === "") return line;
  if (at === body.length && /[\r\n]$/.test(body)) return line + eol;
  return eol + line;
}

/** Units of a body for merging: each line, except that a fenced code block is one unit. Blank lines dropped. */
function mergeUnits(body: string): string[] {
  const units: string[] = [];
  let fence: { ch: string; len: number; lines: string[] } | null = null;
  for (const raw of body.split(/\r\n|\r|\n/)) {
    const line = raw.replace(/\s+$/u, "");
    const f = /^ {0,3}(`{3,}|~{3,})/.exec(line);
    if (fence === null) {
      if (f) fence = { ch: f[1]![0]!, len: f[1]!.length, lines: [line] };
      else if (line.trim() !== "") units.push(line);
    } else {
      fence.lines.push(line);
      if (
        f?.[1]?.startsWith(fence.ch) === true &&
        f[1].length >= fence.len &&
        line.slice(f[0].length).trim() === ""
      ) {
        units.push(fence.lines.join("\n"));
        fence = null;
      }
    }
  }
  if (fence) units.push(fence.lines.join("\n"));
  return units;
}

/** Lines of `from` that `into` does not have (a fenced block moves whole), in `from`'s order. */
export function dreamMergeLines(intoBody: string, fromBody: string): string[] {
  const have = new Set(mergeUnits(intoBody));
  const out: string[] = [];
  for (const u of mergeUnits(fromBody)) {
    if (have.has(u)) continue;
    have.add(u);
    out.push(...u.split("\n"));
  }
  return out;
}

const bigrams = (s: string): Set<string> => {
  const t = s
    .normalize("NFC")
    .toLowerCase()
    .replace(/[^\p{L}\p{N}]+/gu, "");
  const out = new Set<string>();
  for (let i = 0; i + 1 < t.length; i++) out.add(t.slice(i, i + 2));
  return out;
};

const numbers = (s: string): string[] =>
  s.normalize("NFKC").match(/\p{Nd}+(?:[.,:]\p{Nd}+)*/gu) ?? [];

/**
 * Is the added text backed by its source quotes? Every number in it appears in a quote, at least `addSupport` of its
 * letter/digit bigrams occur in the quotes, and it is not much longer than they are. A translated or embellished
 * addition fails: the text must restate the sources in their own words.
 */
export function dreamAdditionSupported(text: string, quotes: readonly string[]): boolean {
  const all = quotes.join("\n");
  const qNums = new Set(numbers(all));
  if (numbers(text).some((n) => !qNums.has(n))) return false;
  const tb = bigrams(text);
  if (tb.size === 0) return false;
  const qb = bigrams(all);
  let hit = 0;
  for (const b of tb) if (qb.has(b)) hit++;
  if (hit / tb.size < DREAM_LIMITS.addSupport) return false;
  return text.length <= 2 * all.length + 20;
}

/** A source reference written after added text: a note link, or a Markdown link to the web page. */
function sourceRef(s: DreamVerifiedSource): string {
  if (s.kind === "note")
    return formatNoteLink(s.span.noteId, { text: s.title === "" ? null : s.title });
  const host = /^https?:\/\/([^/?#]+)/i.exec(s.url)?.[1] ?? "source";
  const url = /[()]/.test(s.url) ? `<${s.url}>` : s.url;
  return `[${host}](${url})`;
}

function verifySource(c: Ctx, s: DreamSource, target: string): DreamVerifiedSource {
  if (s.kind === "note") {
    const n = note(c, s.note);
    if (n.id === target) return drop("source-not-checkable", "a note source must be another note");
    if (!isUlid(n.id)) return drop("source-not-checkable", "the source note has no id to link to");
    return { kind: "note", span: span(c, n.id, s.quote, DREAM_LIMITS.sourceQuote), title: n.title };
  }
  if (!c.req.web) return drop("web-off", "web sources are not allowed in this run");
  if (!isOpenableUrl(s.url) || !/^https?:\/\//i.test(s.url) || /[\s<>]/u.test(s.url))
    return drop("source-not-checkable", "the web source is not an http(s) URL");
  return { kind: "web", url: s.url, title: "", quote: s.quote };
}

function verifyAdd(
  c: Ctx,
  a: Extract<DreamAction, { action: "add" }>,
  web: DreamVerifyContext["web"],
) {
  if (!c.req.allowAdditions) return drop("additions-off", "new information is off for this run");
  const n = note(c, a.note);
  const text = a.text.replace(/\s+/gu, " ").trim();
  if (text === "" || text.length > DREAM_LIMITS.addText)
    return drop("unsafe-text", "the added text is empty or too long");
  // Plain text only: no links, labels, embeds, HTML, code, strikethrough, URLs, or a line that becomes a block.
  if (/[[\]<>`]|~~|:\/\/|www\./u.test(text) || /^(?:[#>*+\-|=]|\d+[.)]\s)/u.test(text))
    return drop("unsafe-text", "the added text has markup");
  if (a.sources.length === 0) return drop("no-source", "new information needs a source");
  const sources: DreamVerifiedSource[] = [];
  const quotes: string[] = [];
  for (const s of a.sources) {
    const v = verifySource(c, s, n.id);
    if (v.kind === "web") {
      const r = web?.(v.url);
      if (web === undefined) return drop("web-off", "this run has no web results");
      if (r === undefined)
        return drop("web-not-found", "the URL was not returned by a search in this run");
      const m = findDreamQuote(r.text, s.quote, DREAM_LIMITS.sourceQuote);
      if (m === null) return drop("quote-not-found", "the web quote is not in the search result");
      const quote = r.text.slice(m.from, m.to);
      sources.push({
        kind: "web",
        url: r.url,
        title: r.title.replace(/\s+/gu, " ").trim().slice(0, 200),
        quote,
      });
      quotes.push(quote);
    } else {
      sources.push(v);
      quotes.push(v.span.quote);
    }
  }
  if (!dreamAdditionSupported(text, quotes))
    return drop("unsupported-text", "the added text is not backed by the quoted sources");
  let at = n.body.length;
  if (a.after !== null) {
    if (findDreamQuote(n.sentText, a.after) === null)
      return drop("anchor-not-found", "the insert point is not in the note");
    const m = findDreamQuote(n.body, a.after);
    if (m === null) return drop("anchor-not-found", "the insert point is not in the note");
    if (m.count > 1) return drop("anchor-not-unique", "the insert point occurs more than once");
    at = lineEnd(n.body, m.to);
  }
  const refs = [...new Set(sources.map(sourceRef))].join(", ");
  const insert = newLineInsert(n.body, at, `${text} (${refs})`);
  return {
    change: { action: "add" as const, note: n.id, at, text, insert, sources },
    touched: [n],
  };
}

function verifyChange(
  c: Ctx,
  a: DreamAction,
  evidence: DreamSpan[],
  web: DreamVerifyContext["web"],
): { change: DreamChange; touched: DreamNote[] } {
  switch (a.action) {
    case "link": {
      const from = note(c, a.from);
      const to = note(c, a.to);
      if (from.id === to.id) return drop("same-note", "a note cannot link to itself");
      if (!isUlid(to.id)) return drop("unknown-note", "the target note has no id to link to");
      if (from.body.toUpperCase().includes(`[[${to.id.toUpperCase()}`))
        return drop("already-linked", "the note already links there");
      if (!evidence.some((e) => e.noteId === to.id))
        return drop("no-evidence", "a link needs a quote from the target note");
      const anchor = a.anchor.trim();
      if (anchor.length < 2 || /[\r\n[\]]/.test(anchor))
        return drop("anchor-not-found", "the anchor is not usable");
      if (!from.sentText.includes(anchor))
        return drop("anchor-not-found", "the anchor is not in the note as sent");
      const count = dreamCountExact(from.body, anchor);
      if (count === 0) return drop("anchor-not-found", "the anchor is not in the note");
      if (count > 1) return drop("anchor-not-unique", "the anchor occurs more than once");
      const at = from.body.indexOf(anchor);
      if (protectedRanges(from.body).some(([x, y]) => at < y && at + anchor.length > x))
        return drop("anchor-not-found", "the anchor is inside a link or code");
      return { change: { action: "link", from: from.id, to: to.id, anchor, at }, touched: [from] };
    }
    case "merge": {
      const into = note(c, a.into);
      const from = note(c, a.from);
      if (into.id === from.id) return drop("same-note", "a note cannot merge into itself");
      const lines = dreamMergeLines(into.body, from.body);
      return {
        change: { action: "merge", into: into.id, from: from.id, lines },
        touched: [into, from],
      };
    }
    case "label": {
      const n = note(c, a.note);
      const want = a.label
        .trim()
        .replace(/^\[(.*)\]$/u, "$1")
        .normalize("NFC");
      const label = c.req.labels.find((l) => l.normalize("NFC") === want);
      if (label === undefined)
        return drop("label-undefined", "the label is not defined in the vault");
      if (findLabels(n.body, c.req.labels).some((l) => l.name === label && !l.resolved))
        return drop("label-present", "the note already has the label");
      return { change: { action: "label", note: n.id, label }, touched: [n] };
    }
    case "group": {
      const n = note(c, a.note);
      const group = c.req.groups.find((g) => g === a.group.trim());
      if (group === undefined) return drop("group-unknown", "the group does not exist");
      if (group === n.group) return drop("same-group", "the note is already in that group");
      return { change: { action: "group", note: n.id, from: n.group, to: group }, touched: [] };
    }
    case "tidy": {
      const n = note(c, a.note);
      const old = a.old.replace(/\r\n|\r|\n/g, lineBreakOf(n.body));
      if (old.trim() === "" || old.length > DREAM_LIMITS.tidy || !n.sentText.includes(old))
        return drop("tidy-not-found", "the text to tidy is not in the note as sent");
      const count = dreamCountExact(n.body, old);
      if (count === 0) return drop("tidy-not-found", "the text to tidy is not in the note");
      if (count > 1) return drop("anchor-not-unique", "the text to tidy occurs more than once");
      const neu = a.new.replace(/\r\n|\r|\n/g, lineBreakOf(n.body));
      if (neu === old) return drop("tidy-no-change", "the tidy changes nothing");
      const wo = words(old);
      const wn = words(neu);
      if (wo.length !== wn.length || wo.some((w, i) => w !== wn[i]))
        return drop("tidy-changes-words", "a tidy must keep the same words in the same order");
      if (marks(old) !== marks(neu))
        return drop("tidy-changes-marks", "a tidy must keep links, labels and punctuation");
      return {
        change: { action: "tidy", note: n.id, at: n.body.indexOf(old), old, new: neu },
        touched: [n],
      };
    }
    case "remind": {
      const item = span(c, a.note, a.item);
      return { change: { action: "remind", note: item.noteId, item }, touched: [] };
    }
    case "add":
      return verifyAdd(c, a, web);
  }
}

/**
 * Verifies one model answer for `request`. Returns the proposal, `none`, or the reason it was dropped. Pure and
 * deterministic: the same request, answer and current notes give the same verdict.
 */
export function verifyDreamAnswer(
  request: DreamRequest,
  answer: string,
  ctx: DreamVerifyContext,
): DreamVerdict {
  const inCandidate = new Set(request.candidate.notes.map(idKey));
  const c: Ctx = {
    req: request,
    sent: new Map(
      request.notes.filter((n) => inCandidate.has(idKey(n.id))).map((n) => [idKey(n.id), n]),
    ),
    current: ctx.current,
    cache: new Map(),
  };
  try {
    const a = parseAnswer(answer);
    if (a.action === "none") return { ok: false, none: true };
    if (!DREAM_ACTIONS[request.candidate.kind].includes(a.action))
      return drop(
        "action-not-allowed",
        `"${a.action}" is not allowed for a ${request.candidate.kind} candidate`,
      );
    if (a.action === "add" && !request.allowAdditions)
      return drop("additions-off", "new information is off for this run");
    const evidence = a.evidence.map((e) => span(c, e.note, e.quote));
    const { change, touched } = verifyChange(c, a, evidence, ctx.web);
    // An addition's verified sources are its evidence (a web source has no note span but was checked above).
    let checked = evidence.length;
    if (change.action === "add") {
      for (const s of change.sources) if (s.kind === "note") evidence.push(s.span);
      checked += change.sources.length;
    }
    if (checked === 0) return drop("no-evidence", "the answer quotes nothing");
    const fingerprint = dreamFingerprint(change);
    if (ctx.suppressed?.has(fingerprint) === true)
      return drop("not-again", "the user asked not to see this again");
    const bases: Record<string, string> = {};
    for (const n of touched) bases[n.id] = textHash(n.body);
    const proposal: DreamProposal = {
      fingerprint,
      candidateId: request.candidate.id,
      candidateKind: request.candidate.kind,
      change,
      why: a.why,
      evidence,
      addition: change.action === "add",
      bases,
      score: dreamScore(request.candidate.strength, change.action, checked),
    };
    return { ok: true, proposal };
  } catch (e) {
    if (e instanceof Drop) return { ok: false, none: false, reason: e.reason, detail: e.message };
    throw e;
  }
}

// ---------------------------------------------------------------------------------------------------------------
// Accept

/** What accepting a proposal does. The app saves a revision of every note in `edits`/`trash` first. */
export type DreamAcceptPlan =
  | {
      ok: true;
      /** Body edits per note (offsets into the current body), checked against `base` like a text-edit suggestion. */
      edits: { noteId: string; base: string; edits: AiTextEdit[] }[];
      /** Notes to move to the trash (merge), never deleted. */
      trash: string[];
      move: { noteId: string; group: string } | null;
    }
  | { ok: false; reason: "stale" | "gone" };

/**
 * Turns a proposal into edits on the notes' current bodies. Refuses with `stale` when a touched note's body changed
 * since verification and `gone` when a note it needs is gone (or now `locked`), so a proposal reviewed later never
 * applies over changed text. `remind` plans no change.
 */
export function planDreamAccept(p: DreamProposal, current: DreamCurrentNote): DreamAcceptPlan {
  const bodies = new Map<string, DreamNote>();
  for (const [id, base] of Object.entries(p.bases)) {
    const n = current(id);
    // A note that became read-only or a code note since verification is treated as gone: never rewritten.
    if (n === null || n.locked === true) return { ok: false, reason: "gone" };
    if (textHash(n.body) !== base) return { ok: false, reason: "stale" };
    bodies.set(id, n);
  }
  const ch = p.change;
  const one = (id: string, edits: AiTextEdit[]) => [{ noteId: id, base: p.bases[id]!, edits }];
  switch (ch.action) {
    case "link": {
      const to = current(ch.to);
      if (to === null) return { ok: false, reason: "gone" };
      const edits = linkEdits(
        bodies.get(ch.from)!.body,
        [{ toNoteId: ch.to, anchor: ch.anchor }],
        () => to.title,
      );
      return { ok: true, edits: one(ch.from, edits), trash: [], move: null };
    }
    case "merge": {
      const body = bodies.get(ch.into)!.body;
      const edits: AiTextEdit[] = [];
      if (ch.lines.length > 0) {
        const eol = lineBreakOf(body);
        const block = ch.lines.join(eol);
        const insert =
          body === "" ? block : /[\r\n]$/.test(body) ? eol + block + eol : eol + eol + block;
        edits.push({ from: body.length, to: body.length, expected: "", insert });
      }
      return { ok: true, edits: one(ch.into, edits), trash: [ch.from], move: null };
    }
    case "label":
      return {
        ok: true,
        edits: one(ch.note, labelEdits(bodies.get(ch.note)!.body, [ch.label], [])),
        trash: [],
        move: null,
      };
    case "group": {
      const n = current(ch.note);
      if (n === null) return { ok: false, reason: "gone" };
      if (n.group !== ch.from) return { ok: false, reason: "stale" };
      return { ok: true, edits: [], trash: [], move: { noteId: ch.note, group: ch.to } };
    }
    case "tidy":
      return {
        ok: true,
        edits: one(ch.note, [
          { from: ch.at, to: ch.at + ch.old.length, expected: ch.old, insert: ch.new },
        ]),
        trash: [],
        move: null,
      };
    case "remind":
      return { ok: true, edits: [], trash: [], move: null };
    case "add":
      return {
        ok: true,
        edits: one(ch.note, [{ from: ch.at, to: ch.at, expected: "", insert: ch.insert }]),
        trash: [],
        move: null,
      };
  }
}
