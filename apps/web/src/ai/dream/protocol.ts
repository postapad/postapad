// The Ideas tab in the AI panel's own window: the Dreaming part of the panel window protocol (pure, unit-tested).
//
// The main window owns Dreaming: the controller, the run, the proposals database and every write to a note (one
// writer). The panel window only mirrors what the main window shows and sends the user's clicks as intents:
//
//   window → main  { kind: "action", action: { act: "dream", call: DreamCall } }
//     start                          the tab is shown (also again after either window reloaded): main loads the saved
//                                    ideas, follows its controller while the window lives and sends a full snapshot
//     options {scope, additions, web}  the run choices (main keeps them)
//     prepare | run | cancel-preview | stop | close-report   the run steps, in the order the buttons allow
//     accept | undo | reject | not-again | dismiss {fingerprint}   one card; main re-checks the card's state first
//     open {span}                    open a note at a quoted span (in the main window)
//
//   main → window  { kind: "dream", rev, full, view: DreamView }
//     a whole snapshot of what the tab shows (never the run plan with note texts: only its preview numbers). `rev`
//     grows per main window; `full` starts a new count (main reloaded, or the window said start). A snapshot older
//     than the copy is dropped, so a late one cannot undo a newer one.
//
// Reconnect: when the main window reloads the window shows "waiting" (`main-gone`) and keeps its copy read-only; the
// new main window answers the window's hello, the link goes live and the tab sends `start` again. When the panel
// window reloads it starts empty, says hello and, with the Ideas tab shown, `start`. Nothing is polled.
import { cleanWebUrl, type DreamRunReport, type DreamSpan } from "@postapad/core";
import type { DreamPreview, DreamRunOptions, DreamScope } from "./run";
import type { DreamRecord } from "./store";

export type DreamPhase = "idle" | "preparing" | "preview" | "running" | "done";

/** What a card says after a failed accept or undo (the card stays). */
export type DreamCardNotice = "stale" | "gone" | "failed" | "changed";

/** Everything the Ideas tab shows; the same shape in the main window and the panel window. */
export interface DreamView {
  phase: DreamPhase;
  options: DreamRunOptions;
  preview: DreamPreview | null;
  progress: { done: number; total: number } | null;
  report: DreamRunReport | null;
  error: string | null;
  cancelled: boolean;
  /** Where the run would go (provider name and model), or null when none is set up. */
  target: { providerId: string; name: string; model: string } | null;
  webAvailable: boolean;
  records: DreamRecord[];
  notices: Record<string, DreamCardNotice>;
  /** Cards with an accept, undo or reject on the way. */
  busy: string[];
  /** The scope choices (read in the main window, which has the notes). */
  groups: string[];
  labels: string[];
  /** The saved ideas were read (until then the tab does not say "no ideas"). */
  loaded: boolean;
}

export type DreamCall =
  | { call: "start" | "prepare" | "run" | "cancel-preview" | "stop" | "close-report" }
  | { call: "options"; options: DreamRunOptions }
  | { call: "accept" | "undo" | "reject" | "not-again" | "dismiss"; fingerprint: string }
  | { call: "open"; span: DreamSpan };

/** What the tab's buttons do: the controller itself in the main window, intents to it from the panel window. */
export interface DreamActions {
  start(): void;
  setOptions(options: DreamRunOptions): void;
  prepare(): void;
  run(): void;
  cancelPreview(): void;
  stop(): void;
  closeReport(): void;
  card(call: "accept" | "undo" | "reject" | "not-again" | "dismiss", fingerprint: string): void;
  open(span: DreamSpan): void;
}

/** Calls the actions for an intent (the main window's side). */
export function runDreamCall(act: DreamActions, c: DreamCall): void {
  switch (c.call) {
    case "start":
      act.start();
      return;
    case "options":
      act.setOptions(c.options);
      return;
    case "prepare":
      act.prepare();
      return;
    case "run":
      act.run();
      return;
    case "cancel-preview":
      act.cancelPreview();
      return;
    case "stop":
      act.stop();
      return;
    case "close-report":
      act.closeReport();
      return;
    case "open":
      act.open(c.span);
      return;
    default:
      act.card(c.call, c.fingerprint);
  }
}

// ---- validation ----

const MAX_SHORT = 4_000;
const MAX_TEXT = 200_000;
const MAX_RECORDS = 500;
const MAX_LIST = 2_000;

const isStr = (v: unknown, max = MAX_SHORT): v is string =>
  typeof v === "string" && v.length <= max;
const isNum = (v: unknown): v is number => typeof v === "number" && Number.isFinite(v);
const isObj = (v: unknown): v is Record<string, unknown> =>
  typeof v === "object" && v !== null && !Array.isArray(v);
const strList = (v: unknown, max = MAX_LIST): v is string[] =>
  Array.isArray(v) && v.length <= max && v.every((x) => isStr(x));
const strRecord = (v: unknown): v is Record<string, string> =>
  isObj(v) && Object.keys(v).length <= MAX_LIST && Object.values(v).every((x) => isStr(x));

const PHASES: readonly DreamPhase[] = ["idle", "preparing", "preview", "running", "done"];
const NOTICES: readonly DreamCardNotice[] = ["stale", "gone", "failed", "changed"];
const CARD_CALLS = ["accept", "undo", "reject", "not-again", "dismiss"] as const;
const PLAIN_CALLS = ["start", "prepare", "run", "cancel-preview", "stop", "close-report"] as const;

const oneOf = <T extends string>(list: readonly T[], v: unknown): v is T =>
  typeof v === "string" && (list as readonly string[]).includes(v);

function parseScope(v: unknown): DreamScope | null {
  if (!isObj(v)) return null;
  switch (v.kind) {
    case "all":
    case "changed":
      return { kind: v.kind };
    case "group":
      return isStr(v.group) ? { kind: "group", group: v.group } : null;
    case "label":
      return isStr(v.label) ? { kind: "label", label: v.label } : null;
    case "note":
      return isStr(v.id, 64) ? { kind: "note", id: v.id } : null;
    default:
      return null;
  }
}

export function parseDreamOptions(v: unknown): DreamRunOptions | null {
  if (!isObj(v) || typeof v.allowAdditions !== "boolean" || typeof v.useWeb !== "boolean")
    return null;
  const scope = parseScope(v.scope);
  return scope ? { scope, allowAdditions: v.allowAdditions, useWeb: v.useWeb } : null;
}

const isSpan = (v: unknown): v is DreamSpan =>
  isObj(v) && isStr(v.noteId, 64) && isStr(v.quote, MAX_TEXT) && isNum(v.from) && isNum(v.to);

function isSource(v: unknown): boolean {
  if (!isObj(v)) return false;
  if (v.kind === "note") return isSpan(v.span) && isStr(v.title);
  // Only an http(s) address the app itself would accept becomes a link in the window.
  return (
    v.kind === "web" &&
    isStr(v.url) &&
    cleanWebUrl(v.url) === v.url &&
    isStr(v.title) &&
    isStr(v.quote, MAX_TEXT)
  );
}

/** The change, when every field the card shows has the right type. */
function isChange(v: unknown): boolean {
  if (!isObj(v)) return false;
  switch (v.action) {
    case "link":
      return isStr(v.from) && isStr(v.to) && isStr(v.anchor, MAX_TEXT) && isNum(v.at);
    case "merge":
      return isStr(v.into) && isStr(v.from) && strList(v.lines, 100_000);
    case "label":
      return isStr(v.note) && isStr(v.label);
    case "group":
      return isStr(v.note) && isStr(v.from) && isStr(v.to);
    case "tidy":
      return isStr(v.note) && isNum(v.at) && isStr(v.old, MAX_TEXT) && isStr(v.new, MAX_TEXT);
    case "remind":
      return isStr(v.note) && isSpan(v.item);
    case "add":
      return (
        isStr(v.note) &&
        isNum(v.at) &&
        isStr(v.text, MAX_TEXT) &&
        isStr(v.insert, MAX_TEXT) &&
        Array.isArray(v.sources) &&
        v.sources.length <= 10 &&
        v.sources.every(isSource)
      );
    default:
      return false;
  }
}

function isRecord(v: unknown): v is DreamRecord {
  if (!isObj(v) || !isStr(v.fingerprint) || (v.state !== "open" && v.state !== "accepted"))
    return false;
  const p = v.proposal;
  return (
    strRecord(v.titles) &&
    isObj(p) &&
    isStr(p.fingerprint) &&
    isStr(p.why) &&
    typeof p.addition === "boolean" &&
    Array.isArray(p.evidence) &&
    p.evidence.length <= 50 &&
    p.evidence.every(isSpan) &&
    isChange(p.change)
  );
}

function isReport(v: unknown): v is DreamRunReport {
  return (
    isObj(v) &&
    [
      "notesSent",
      "candidates",
      "requests",
      "inputTokens",
      "outputTokens",
      "none",
      "kept",
      "overCap",
    ]
      .map((k) => v[k])
      .every(isNum) &&
    isObj(v.dropped) &&
    Object.values(v.dropped).every(isNum)
  );
}

function isPreview(v: unknown): v is DreamPreview {
  return (
    isObj(v) &&
    isNum(v.notes) &&
    isNum(v.requests) &&
    isNum(v.chars) &&
    isNum(v.candidates) &&
    typeof v.capped === "boolean"
  );
}

function parseProgress(v: unknown): DreamView["progress"] | undefined {
  return isObj(v) && isNum(v.done) && isNum(v.total) ? { done: v.done, total: v.total } : undefined;
}

function parseTarget(v: unknown): DreamView["target"] | undefined {
  return isObj(v) && isStr(v.providerId) && isStr(v.name) && isStr(v.model)
    ? { providerId: v.providerId, name: v.name, model: v.model }
    : undefined;
}

/** A snapshot from the main window, or null when anything the tab reads is not valid. */
export function parseDreamView(v: unknown): DreamView | null {
  if (!isObj(v) || !oneOf(PHASES, v.phase)) return null;
  const options = parseDreamOptions(v.options);
  if (!options) return null;
  if (v.preview !== null && !isPreview(v.preview)) return null;
  const progress = v.progress === null ? null : parseProgress(v.progress);
  if (progress === undefined) return null;
  if (v.report !== null && !isReport(v.report)) return null;
  if (v.error !== null && !isStr(v.error)) return null;
  if (
    typeof v.cancelled !== "boolean" ||
    typeof v.webAvailable !== "boolean" ||
    typeof v.loaded !== "boolean"
  )
    return null;
  const target = v.target === null ? null : parseTarget(v.target);
  if (target === undefined) return null;
  if (!Array.isArray(v.records) || v.records.length > MAX_RECORDS || !v.records.every(isRecord))
    return null;
  if (!isObj(v.notices) || !Object.values(v.notices).every((n) => oneOf(NOTICES, n))) return null;
  if (!strList(v.busy) || !strList(v.groups) || !strList(v.labels)) return null;
  return {
    phase: v.phase,
    options,
    preview: v.preview,
    progress,
    report: v.report,
    error: v.error,
    cancelled: v.cancelled,
    target,
    webAvailable: v.webAvailable,
    records: v.records,
    notices: v.notices as Record<string, DreamCardNotice>,
    busy: v.busy,
    groups: v.groups,
    labels: v.labels,
    loaded: v.loaded,
  };
}

/** An intent from the panel window, or null when it is not valid. */
export function parseDreamCall(v: unknown): DreamCall | null {
  if (!isObj(v)) return null;
  if (oneOf(PLAIN_CALLS, v.call)) return { call: v.call };
  if (oneOf(CARD_CALLS, v.call))
    return isStr(v.fingerprint) ? { call: v.call, fingerprint: v.fingerprint } : null;
  if (v.call === "options") {
    const options = parseDreamOptions(v.options);
    return options ? { call: "options", options } : null;
  }
  if (v.call === "open") return isSpan(v.span) ? { call: "open", span: v.span } : null;
  return null;
}

// ---- the window's copy ----

export interface DreamCopy {
  rev: number | null;
  view: DreamView | null;
}

/** What the window shows before the main window's first snapshot (nothing loaded yet). */
export const emptyDreamView = (): DreamView => ({
  phase: "idle",
  options: { scope: { kind: "all" }, allowAdditions: false, useWeb: false },
  preview: null,
  progress: null,
  report: null,
  error: null,
  cancelled: false,
  target: null,
  webAvailable: false,
  records: [],
  notices: {},
  busy: [],
  groups: [],
  labels: [],
  loaded: false,
});

export const emptyDreamCopy = (): DreamCopy => ({ rev: null, view: null });

/** The copy after a snapshot; one older than the copy is dropped (`null`: nothing changes). */
export function applyDreamUpdate(
  copy: DreamCopy,
  u: { rev: number; full: boolean; view: DreamView },
): DreamCopy | null {
  if (!u.full && copy.rev !== null && u.rev <= copy.rev) return null;
  return { rev: u.rev, view: u.view };
}
