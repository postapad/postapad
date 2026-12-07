// Dream ranking, fingerprints, settings and the run report (pure, deterministic: no clock, no randomness).
import { textHash } from "../suggestion";
import { normalizeQuote } from "../harness/cite";
import type {
  DreamActionName,
  DreamCandidateKind,
  DreamChange,
  DreamProposal,
  DreamRunReport,
  DreamSettings,
  DreamVerdict,
} from "./types";

/** Default and upper limit of proposals kept per run. */
export const DREAM_MAX_PROPOSALS_DEFAULT = 5;
export const DREAM_MAX_PROPOSALS_LIMIT = 10;

/** How much a kind of change is worth reviewing, all else equal. */
const ACTION_WEIGHT: Record<DreamActionName, number> = {
  merge: 1,
  link: 0.9,
  add: 0.8,
  label: 0.7,
  group: 0.6,
  remind: 0.5,
  tidy: 0.4,
};

/** Score 0..1: candidate strength × action weight × evidence factor (1 quote 0.73, 3 or more quotes 1). */
export function dreamScore(strength: number, action: DreamActionName, evidence: number): number {
  const s = Number.isFinite(strength) ? Math.min(1, Math.max(0, strength)) : 0;
  return s * ACTION_WEIGHT[action] * (0.6 + (0.4 * Math.min(Math.max(evidence, 0), 3)) / 3);
}

const ids = (...xs: string[]): string =>
  xs
    .map((x) => x.toUpperCase())
    .sort()
    .join(",");

/** Candidate id: kind plus the sorted note ids (stable across runs over the same notes). */
export const dreamCandidateId = (kind: DreamCandidateKind, noteIds: readonly string[]): string =>
  `${kind}:${ids(...noteIds)}`;

/** The identity of a proposal for "Not again" and de-duplication: what it changes, not how the model said it. */
export function dreamFingerprint(c: DreamChange): string {
  switch (c.action) {
    case "link":
      return `link:${ids(c.from, c.to)}`;
    case "merge":
      return `merge:${ids(c.into, c.from)}`;
    case "label":
      return `label:${ids(c.note)}:${c.label.normalize("NFC").toLowerCase()}`;
    case "group":
      return `group:${ids(c.note)}:${c.to}`;
    case "tidy":
      return `tidy:${ids(c.note)}:${textHash(c.old)}`;
    case "remind":
      return `remind:${ids(c.note)}:${textHash(normalizeQuote(c.item.quote))}`;
    case "add": {
      const src = c.sources
        .map((s) => (s.kind === "note" ? s.span.noteId.toUpperCase() : s.url))
        .sort();
      return `add:${ids(c.note)}:${src.join(",")}`;
    }
  }
}

/** Keeps the best `max` proposals: one per fingerprint, by score, ties by fingerprint. The rest are discarded. */
export function rankDreamProposals(
  proposals: readonly DreamProposal[],
  max: number,
): { kept: DreamProposal[]; overCap: number } {
  const best = new Map<string, DreamProposal>();
  for (const p of proposals) {
    const had = best.get(p.fingerprint);
    if (had === undefined || p.score > had.score) best.set(p.fingerprint, p);
  }
  const sorted = [...best.values()].sort((a, b) =>
    b.score !== a.score
      ? b.score - a.score
      : a.fingerprint < b.fingerprint
        ? -1
        : a.fingerprint > b.fingerprint
          ? 1
          : 0,
  );
  const cap = clampMaxProposals(max);
  return { kept: sorted.slice(0, cap), overCap: Math.max(0, sorted.length - cap) };
}

export function clampMaxProposals(n: unknown): number {
  if (typeof n !== "number" || !Number.isFinite(n)) return DREAM_MAX_PROPOSALS_DEFAULT;
  return Math.min(DREAM_MAX_PROPOSALS_LIMIT, Math.max(1, Math.round(n)));
}

export const DEFAULT_DREAM_SETTINGS: DreamSettings = {
  enabled: false,
  exclude: [],
  maxProposals: DREAM_MAX_PROPOSALS_DEFAULT,
};

/** Reads `ai.dream` field by field; anything invalid falls back to the default (off). */
export function normalizeDreamSettings(raw: unknown): DreamSettings {
  if (typeof raw !== "object" || raw === null) return { ...DEFAULT_DREAM_SETTINGS, exclude: [] };
  const o = raw as Record<string, unknown>;
  const exclude = Array.isArray(o.exclude)
    ? [
        ...new Set(o.exclude.filter((g): g is string => typeof g === "string" && g.trim() !== "")),
      ].slice(0, 200)
    : [];
  return { enabled: o.enabled === true, exclude, maxProposals: clampMaxProposals(o.maxProposals) };
}

/** True when `group` is an excluded group or inside one (`a/b` is inside `a`). */
export function isDreamExcluded(group: string, exclude: readonly string[]): boolean {
  return exclude.some((e) => group === e || group.startsWith(`${e}/`));
}

export const emptyDreamReport = (): DreamRunReport => ({
  notesSent: 0,
  candidates: 0,
  requests: 0,
  inputTokens: 0,
  outputTokens: 0,
  none: 0,
  kept: 0,
  overCap: 0,
  dropped: {},
});

/** Counts one verdict in the report (returns a new report; verified proposals are counted by `kept`/`overCap`). */
export function countDreamVerdict(r: DreamRunReport, v: DreamVerdict): DreamRunReport {
  if (v.ok) return r;
  if (v.none) return { ...r, none: r.none + 1 };
  return { ...r, dropped: { ...r.dropped, [v.reason]: (r.dropped[v.reason] ?? 0) + 1 } };
}
