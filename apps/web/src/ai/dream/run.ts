// The Dreaming runner: user-started only (nothing here schedules anything). One request per deterministic candidate
// goes through the job queue (one running job per provider, J-2); every answer is verified by code before it can
// become a card; the best `maxProposals` are kept and saved (nothing is reported saved before it is). No note is
// changed here: accepting is `accept.ts`.
import {
  applyModelParams,
  countDreamVerdict,
  dreamPrompt,
  emptyDreamReport,
  findDreamCandidates,
  findLabelMatches,
  rankDreamProposals,
  verifyDreamAnswer,
  type AiChatRequest,
  type AiChatResult,
  type AiModelParams,
  type DreamCandidate,
  type DreamCandidateNote,
  type DreamNote,
  type DreamPromptStyle,
  type DreamProposal,
  type DreamRequest,
  type DreamRunReport,
  type DreamSentNote,
  type DreamSettings,
  type DreamWebResult,
} from "@postapad/core";
import type { JobStore } from "../jobs";
import type { DreamRecord, DreamStore } from "./store";

/** What a run looks at. */
export type DreamScope =
  | { kind: "all" }
  | { kind: "group"; group: string }
  | { kind: "label"; label: string }
  /** Notes changed since the last finished run (all of them when there was none). */
  | { kind: "changed" }
  | { kind: "note"; id: string };

/** The per-run choices. Both default to off. */
export interface DreamRunOptions {
  scope: DreamScope;
  allowAdditions: boolean;
  useWeb: boolean;
}

/** Hard limits of one run (cost and review load). */
export const DREAM_RUN_LIMITS = { notes: 200, requests: 30 } as const;

/** Where the app plugs in. Everything the runner reads or writes goes through here (tests pass fakes). */
export interface DreamRunDeps {
  settings(): DreamSettings;
  jobs: JobStore;
  store: DreamStore;
  now(): number;
  /** Every note that is not in the trash, with its body (after the frontmatter). */
  readAll(): Promise<DreamCandidateNote[]>;
  /** The current state of notes by id (null = gone or in the trash), read fresh. */
  readCurrent(ids: readonly string[]): Promise<Map<string, DreamNote | null>>;
  /** Defined label names and existing groups of the vault. */
  labels(): string[];
  groups(): string[];
  target: { providerId: string; model: string; style: DreamPromptStyle };
  params: AiModelParams;
  /** How many characters one request may hold in total (notes plus instructions). */
  roomChars: number;
  /** How the web may be used by this run: null = not at all. */
  web: "native" | "endpoint" | null;
  maxWebSearches: number;
  language?: string;
}

export interface DreamPreview {
  notes: number;
  requests: number;
  chars: number;
  /** More candidates were found than one run takes. */
  capped: boolean;
  candidates: number;
}

export interface DreamPlan {
  requests: DreamRequest[];
  preview: DreamPreview;
  options: DreamRunOptions;
  /** The titles of every note named by a request. */
  titles: Record<string, string>;
}

const KIND_ORDER = { duplicate: 0, related: 1, unfinished: 2, orphan: 3 } as const;

/** Room for the notes of one request: the budget minus the instructions, shared by its notes. */
const OVERHEAD_CHARS = 4_000;

const isoOf = (n: DreamCandidateNote): string => n.updated;

/** Finds the candidates in scope and builds one request for each (no AI, nothing is sent yet). */
export async function prepareDream(
  deps: DreamRunDeps,
  options: DreamRunOptions,
): Promise<DreamPlan> {
  const settings = deps.settings();
  const all = await deps.readAll();
  const byId = new Map(all.map((n) => [n.id.toUpperCase(), n] as const));
  const last = options.scope.kind === "changed" ? await deps.store.lastRun() : null;
  const inScope = (n: DreamCandidateNote): boolean => {
    const s = options.scope;
    switch (s.kind) {
      case "all":
        return true;
      case "group":
        return n.group === s.group || n.group.startsWith(`${s.group}/`);
      case "label":
        return findLabelMatches(n.body, [s.label]).length > 0;
      case "changed":
        return last === null || Date.parse(isoOf(n)) > last;
      case "note":
        return n.id.toUpperCase() === s.id.toUpperCase();
    }
  };
  const scoped = new Set(all.filter(inScope).map((n) => n.id.toUpperCase()));
  const found = findDreamCandidates(all, {
    now: deps.now(),
    exclude: settings.exclude,
    labels: deps.labels(),
  })
    .map((c) => {
      // Only notes in scope go along with a candidate; the focus note must be one of them.
      if (!scoped.has(c.notes[0]!)) return null;
      const notes = c.notes.filter((id) => scoped.has(id));
      return notes.length === c.notes.length || c.kind === "orphan" ? { ...c, notes } : null;
    })
    .filter((c): c is DreamCandidate => c !== null && (c.kind === "orphan" || c.notes.length > 0))
    .sort(
      (a, b) =>
        b.strength - a.strength ||
        KIND_ORDER[a.kind] - KIND_ORDER[b.kind] ||
        (a.id < b.id ? -1 : 1),
    );

  const requests: DreamRequest[] = [];
  const used = new Set<string>();
  let chars = 0;
  let capped = false;
  for (const c of found) {
    const fresh = c.notes.filter((id) => !used.has(id)).length;
    if (
      requests.length >= DREAM_RUN_LIMITS.requests ||
      used.size + fresh > DREAM_RUN_LIMITS.notes
    ) {
      capped = true;
      continue;
    }
    const share = Math.max(1_000, Math.floor((deps.roomChars - OVERHEAD_CHARS) / c.notes.length));
    const sent: DreamSentNote[] = c.notes.map((id) => {
      const n = byId.get(id)!;
      const cut = n.body.length > share;
      return {
        id: n.id.toUpperCase(),
        title: n.title,
        group: n.group,
        text: cut ? n.body.slice(0, share) : n.body,
        cut,
      };
    });
    for (const n of sent) {
      used.add(n.id);
      chars += n.text.length;
    }
    requests.push({
      candidate: c,
      notes: sent,
      labels: deps.labels(),
      groups: deps.groups(),
      allowAdditions: options.allowAdditions,
      web: options.useWeb && deps.web !== null,
    });
  }
  const titles: Record<string, string> = {};
  for (const r of requests) for (const n of r.notes) titles[n.id] = n.title;
  return {
    requests,
    options,
    titles,
    preview: {
      notes: used.size,
      requests: requests.length,
      chars,
      capped,
      candidates: found.length,
    },
  };
}

export interface DreamProgress {
  done: number;
  total: number;
  report: DreamRunReport;
}

export interface DreamOutcome {
  report: DreamRunReport;
  kept: DreamRecord[];
  /** Set when the run stopped early on an error the user should see (e.g. a bad key). */
  error: string | null;
  cancelled: boolean;
}

/** Waits until the job ends and returns its final state. */
function jobEnded(jobs: JobStore, id: string): Promise<ReturnType<JobStore["getJobs"]>[number]> {
  return new Promise((resolve) => {
    const check = (): boolean => {
      const j = jobs.getJobs().find((x) => x.id === id);
      if (j && (j.state === "done" || j.state === "error" || j.state === "cancelled")) {
        off();
        resolve(j);
        return true;
      }
      return false;
    };
    const off = jobs.subscribe(check);
    check();
  });
}

function requestFor(
  deps: DreamRunDeps,
  r: DreamRequest,
): { req: AiChatRequest; user: string; system: string } {
  const { system, user } = dreamPrompt(r, deps.target.style, deps.language);
  const base: AiChatRequest = {
    model: deps.target.model,
    system,
    messages: [{ role: "user", content: user }],
    maxTokens: null,
    effort: null,
    stopSequences: [],
  };
  const req = applyModelParams(base, deps.params);
  return {
    req:
      r.web && deps.web === "native"
        ? { ...req, webSearch: { maxUses: deps.maxWebSearches } }
        : req,
    user,
    system,
  };
}

/**
 * Runs the plan: one job per request, verify each answer, keep the best `maxProposals`, save them. Aborting stops
 * after the running request and keeps what was already verified.
 */
export async function executeDream(
  deps: DreamRunDeps,
  plan: DreamPlan,
  signal: AbortSignal,
  onProgress: (p: DreamProgress) => void = () => undefined,
): Promise<DreamOutcome> {
  const settings = deps.settings();
  const suppressed = await deps.store.suppressed();
  let report: DreamRunReport = {
    ...emptyDreamReport(),
    notesSent: plan.preview.notes,
    candidates: plan.preview.candidates,
  };
  const proposals: DreamProposal[] = [];
  let error: string | null = null;
  let cancelled = false;
  const ids = new Set<string>();

  for (const [i, r] of plan.requests.entries()) {
    if (signal.aborted) {
      cancelled = true;
      break;
    }
    onProgress({ done: i, total: plan.requests.length, report });
    const { req, user, system } = requestFor(deps, r);
    let got: AiChatResult | null = null;
    const web = r.web && deps.web === "endpoint";
    const job = deps.jobs.enqueue({
      skillId: "dream",
      providerId: deps.target.providerId,
      model: deps.target.model,
      noteId: r.candidate.notes[0] ?? null,
      request: req,
      toSuggestion: (res) => {
        got = res;
        return null;
      },
      ...(web
        ? { harness: { instructions: system, question: user, web: "endpoint", noVault: true } }
        : {}),
    });
    const onAbort = (): void => deps.jobs.cancel(job.id);
    signal.addEventListener("abort", onAbort);
    const ended = await jobEnded(deps.jobs, job.id);
    signal.removeEventListener("abort", onAbort);
    deps.jobs.remove(job.id);
    report = { ...report, requests: report.requests + 1 };
    if (ended.state === "cancelled") {
      cancelled = true;
      break;
    }
    if (ended.state === "error") {
      if (ended.error?.kind === "bad-response") {
        report = countDreamVerdict(report, {
          ok: false,
          none: false,
          reason: "malformed",
          detail: "",
        });
        continue;
      }
      error = ended.error?.message ?? "The request failed.";
      break;
    }
    const result = got as AiChatResult | null;
    if (result === null) {
      report = countDreamVerdict(report, {
        ok: false,
        none: false,
        reason: "malformed",
        detail: "",
      });
      continue;
    }
    report = {
      ...report,
      inputTokens: report.inputTokens + (result.usage?.inputTokens ?? 0),
      outputTokens: report.outputTokens + (result.usage?.outputTokens ?? 0),
    };
    if (result.stop === "max-tokens" || result.stop === "refusal") {
      report = countDreamVerdict(report, {
        ok: false,
        none: false,
        reason: "malformed",
        detail: result.stop,
      });
      continue;
    }
    const idsOf = r.notes.map((n) => n.id);
    const now = await deps.readCurrent(idsOf);
    const sources = new Map<string, DreamWebResult>();
    if (r.web) {
      for (const s of result.web?.sources ?? [])
        sources.set(s.url, { url: s.url, title: s.title, text: s.snippet });
    }
    const verdict = verifyDreamAnswer(r, result.text, {
      current: (id) => now.get(id.toUpperCase()) ?? null,
      ...(r.web ? { web: (url: string) => sources.get(url) } : {}),
      suppressed,
    });
    if (verdict.ok) {
      proposals.push(verdict.proposal);
      for (const id of Object.keys(verdict.proposal.bases)) ids.add(id);
      for (const n of r.notes) ids.add(n.id);
    } else report = countDreamVerdict(report, verdict);
  }

  const { kept, overCap } = rankDreamProposals(proposals, settings.maxProposals);
  const known = await deps.store.list();
  const have = new Set(known.map((k) => k.fingerprint));
  const at = deps.now();
  const records: DreamRecord[] = kept
    .filter((p) => !have.has(p.fingerprint))
    .map((p) => ({
      fingerprint: p.fingerprint,
      state: "open",
      proposal: p,
      titles: titlesFor(plan.titles, p),
      run: { at, providerId: deps.target.providerId, model: deps.target.model },
    }));
  // Saved before it is reported: a failed write is an error, not a quiet loss.
  try {
    await deps.store.put(records);
    if (!cancelled && error === null) await deps.store.setLastRun(at);
  } catch {
    error = "The ideas could not be saved on this device.";
    return { report, kept: [], error, cancelled };
  }
  report = { ...report, kept: records.length, overCap };
  onProgress({ done: plan.requests.length, total: plan.requests.length, report });
  return { report, kept: records, error, cancelled };
}

function titlesFor(titles: Record<string, string>, p: DreamProposal): Record<string, string> {
  const out: Record<string, string> = {};
  const add = (id: string): void => {
    const k = id.toUpperCase();
    if (titles[k] !== undefined) out[k] = titles[k];
  };
  Object.keys(p.bases).forEach(add);
  p.evidence.forEach((e) => add(e.noteId));
  const c = p.change;
  if (c.action === "link") add(c.to);
  if (c.action === "merge") add(c.from);
  if (c.action === "add") for (const s of c.sources) if (s.kind === "note") add(s.span.noteId);
  return out;
}
