// Dreaming: an AI pass over chosen notes that proposes small, checkable changes (pure types, no DOM, no I/O).
//
// Pipeline: deterministic candidates (no AI) -> one request per candidate (strict JSON with exact quotes) ->
// deterministic verification (`verifyDreamAnswer`, drops anything it cannot check) -> rank + cap
// (`rankDreamProposals`). Nothing here writes a note: an accepted proposal becomes text edits through
// `planDreamAccept`, applied by the app only on the user's accept and after a revision is saved.
import type { GroupPath } from "../../format/types";

/** What a deterministic candidate is about. */
export type DreamCandidateKind = "duplicate" | "related" | "unfinished" | "orphan";

/** Why an item of an `unfinished` candidate is open. */
export type DreamOpenReason = "open-checkbox" | "open-label" | "past-due";

/** One open item of a note (`unfinished` candidates): the exact line text as it is in the body. */
export interface DreamOpenItem {
  noteId: string;
  text: string;
  why: DreamOpenReason;
}

/** A candidate found without AI. Only the notes it names are sent for it. */
export interface DreamCandidate {
  /** Stable within a run and across runs over the same notes, e.g. `duplicate:<id>,<id>` (ids sorted). */
  id: string;
  kind: DreamCandidateKind;
  /** Note ids, the focus note first. 1-4 notes. */
  notes: string[];
  /** Deterministic strength 0..1: body similarity (duplicate), shared-term score (related), 1 otherwise. */
  strength: number;
  /** Shared rare terms (`related`), shown to the model and on the card. */
  terms?: string[];
  /** Open items (`unfinished`). */
  items?: DreamOpenItem[];
}

/** A note as the dream code sees it: its body (text after the frontmatter) and where it lives. */
export interface DreamNote {
  id: string;
  title: string;
  group: GroupPath;
  body: string;
  /**
   * True when Dreaming must never change the note: it is read-only (unsupported format version) or a code note,
   * which has no labels or links. Accepting a proposal that changes such a note is refused as `gone`.
   */
  locked?: boolean;
}

/** A note as it was put into the request; `text` may be cut to fit (`cut`). Quotes are checked against `text`. */
export interface DreamSentNote {
  id: string;
  title: string;
  group: GroupPath;
  text: string;
  cut: boolean;
}

/** Everything one candidate's request contains. The same object is given to the prompt builder and to verify. */
export interface DreamRequest {
  candidate: DreamCandidate;
  notes: DreamSentNote[];
  /** The vault's defined labels (names without brackets). */
  labels: string[];
  /** Existing groups a note may be moved to. */
  groups: GroupPath[];
  /** The per-run "new information" checkbox (default off): allows `add` with checkable sources. */
  allowAdditions: boolean;
  /** Web results may be used as sources in this run (web search available and turned on for the run). */
  web: boolean;
}

/** An exact quote from a note, as the model gives it. */
export interface DreamEvidence {
  note: string;
  quote: string;
}

/**
 * Where added information comes from. `note`: a quote from another note of the request. `web`: a URL returned by
 * the web search tool in this run plus a quote of that result's text. Anything else is not a source.
 */
export type DreamSource =
  { kind: "note"; note: string; quote: string } | { kind: "web"; url: string; quote: string };

/** What the model may propose (parsed answer). Each kind is allowed only for some candidate kinds. */
export type DreamAction =
  /** Turn `anchor` (exact words of `from`, found once) into a link to `to`. */
  | { action: "link"; from: string; to: string; anchor: string }
  /** Append the lines of `from` that `into` does not have to `into`, then move `from` to the trash. */
  | { action: "merge"; into: string; from: string }
  /** Add a defined label. */
  | { action: "label"; note: string; label: string }
  /** Move the note to an existing group. */
  | { action: "group"; note: string; group: GroupPath }
  /** Formatting-only rewrite of `old` (exact text, found once): same words in the same order. */
  | { action: "tidy"; note: string; old: string; new: string }
  /** Reminder only: point at an open item. Writes nothing. */
  | { action: "remind"; note: string; item: string }
  /** New information with checkable sources, inserted after the line holding `after` (or at the end). */
  | { action: "add"; note: string; after: string | null; text: string; sources: DreamSource[] };

export type DreamActionName = DreamAction["action"];

/** A parsed model answer. */
export type DreamAnswer =
  { action: "none" } | (DreamAction & { evidence: DreamEvidence[]; why: string });

/** A verified quote: where it is in the note's current body (UTF-16 offsets), for jump links. */
export interface DreamSpan {
  noteId: string;
  quote: string;
  from: number;
  to: number;
}

/** A source that passed verification. `note` spans are in the source note's current body. */
export type DreamVerifiedSource =
  | { kind: "note"; span: DreamSpan; title: string }
  | { kind: "web"; url: string; title: string; quote: string };

/** A verified change: everything the card shows and accept needs, computed by code (not taken from the model). */
export type DreamChange =
  | { action: "link"; from: string; to: string; anchor: string; at: number }
  | { action: "merge"; into: string; from: string; lines: string[] }
  | { action: "label"; note: string; label: string }
  | { action: "group"; note: string; from: GroupPath; to: GroupPath }
  | { action: "tidy"; note: string; at: number; old: string; new: string }
  | { action: "remind"; note: string; item: DreamSpan }
  | {
      action: "add";
      note: string;
      /** Body offset where `insert` goes (end of the anchor line, or the end of the body). */
      at: number;
      text: string;
      /** Exactly what is inserted: a line break, the text, then its source references. */
      insert: string;
      sources: DreamVerifiedSource[];
    };

/** A proposal that passed verification. Persisted until the user decides. */
export interface DreamProposal {
  /** `action:ids…` (plus label/group/source keys); same proposal in a later run = same fingerprint ("Not again"). */
  fingerprint: string;
  candidateId: string;
  candidateKind: DreamCandidateKind;
  change: DreamChange;
  /** One line, trimmed, at most 300 characters. Model text: display only, never written to a note. */
  why: string;
  evidence: DreamSpan[];
  /** True for `add`: shown as "new information" with its sources next to it. */
  addition: boolean;
  /** `textHash` of each touched note's body at verify time; accept refuses when one changed (stale). */
  bases: Record<string, string>;
  /** Ranking score 0..1 (`dreamScore`). */
  score: number;
}

/** Why an answer was dropped. Counted per run in the report. */
export type DreamDropReason =
  | "malformed"
  | "action-not-allowed"
  | "unknown-note"
  | "note-gone"
  | "no-evidence"
  | "quote-not-found"
  | "anchor-not-found"
  | "anchor-not-unique"
  | "already-linked"
  | "same-note"
  | "label-undefined"
  | "label-present"
  | "group-unknown"
  | "same-group"
  | "tidy-not-found"
  | "tidy-no-change"
  | "tidy-changes-words"
  | "tidy-changes-marks"
  | "additions-off"
  | "no-source"
  | "source-not-checkable"
  | "web-off"
  | "web-not-found"
  | "unsafe-text"
  | "unsupported-text"
  | "not-again";

/** The outcome of verifying one answer. `none`: the model proposed nothing (not a drop). */
export type DreamVerdict =
  | { ok: true; proposal: DreamProposal }
  | { ok: false; none: true }
  | { ok: false; none: false; reason: DreamDropReason; detail: string };

/** A note's current state at verify / accept time; null when it is gone or in the trash. */
export type DreamCurrentNote = (noteId: string) => DreamNote | null;

/** A web result returned by the search tool in this run (the text actually returned: snippet or page extract). */
export interface DreamWebResult {
  url: string;
  title: string;
  text: string;
}

/** What verify needs besides the request and the answer. */
export interface DreamVerifyContext {
  current: DreamCurrentNote;
  /** Web results of this run by URL; undefined when the run had no web search. */
  web?: (url: string) => DreamWebResult | undefined;
  /** Fingerprints the user marked "Not again". */
  suppressed?: ReadonlySet<string>;
}

/** Device settings for Dreaming (`ai.dream`). Off by default; user-started only (no schedule). */
export interface DreamSettings {
  enabled: boolean;
  /** Groups whose notes (and sub-groups) are never sent. */
  exclude: GroupPath[];
  /** Proposals kept per run, 1..`DREAM_MAX_PROPOSALS_LIMIT`. */
  maxProposals: number;
}

/** What one run did, for the run report. */
export interface DreamRunReport {
  notesSent: number;
  candidates: number;
  requests: number;
  inputTokens: number;
  outputTokens: number;
  none: number;
  kept: number;
  /** Verified but beyond `maxProposals` (discarded, not queued). */
  overCap: number;
  dropped: Partial<Record<DreamDropReason, number>>;
}
