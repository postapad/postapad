// Job store (J-1..J-5): the main window is the only writer; other windows render a read-only mirror. Order is `seq`,
// never timing-based. Starting a job is always a caller's explicit action; nothing runs by itself except the next
// queued job of a provider once its previous job ended.
import { log } from "../debug/log";
import {
  AiError,
  type AiChainStageInfo,
  type ChainEnd,
  isAiError,
  isJobFinished,
  pruneFinished,
  selectRunnable,
  type AiChatRequest,
  type AiChatResult,
  type AiJob,
  type AiJobError,
  type AiJobNotice,
  type AiWebResult,
  type AiStreamEvent,
  type AiSuggestion,
  type AiSuggestionDecision,
  type AiSuggestionDraft,
  type AiSuggestionParser,
  suggestionFromDraft,
} from "@postapad/core";
import { t } from "../i18n";

/** Runs one job's request (provider lookup, retry, streaming) and resolves with the whole result. */
export type JobRunner = (
  job: AiJob,
  signal: AbortSignal,
  onEvent: (e: AiStreamEvent) => void,
  harness?: JobHarness,
) => Promise<AiChatResult>;

/** A job that may explore the notes with the read-only vault tools (when exploring is on); else it runs `request`. */
export interface JobHarness {
  /** The skill's filled instructions (the task). */
  instructions: string;
  /** The first user message of the exploring run. */
  question: string;
  /** The run may search the web through the app's endpoint tool (native search rides on the request). */
  web?: "endpoint";
  /** Do not give the model the vault tools (only the notes the caller chose are sent): a web-only run. */
  noVault?: boolean;
}

export interface NewJob {
  skillId: string;
  providerId: string;
  model: string;
  noteId: string | null;
  /** The exact request; kept as `sent` (it never contains a key). */
  request: AiChatRequest;
  /**
   * Turns the finished result into a suggestion (stored on `AiJob.suggestion`, applied only on accept). Without it
   * the job only shows its text. A parser that throws fails the job ("bad-response").
   */
  toSuggestion?: AiSuggestionParser;
  harness?: JobHarness;
  /** Shown on the card from the start (e.g. only part of the text was sent). */
  notices?: AiJobNotice[];
  part?: { group: string; index: number; count: number };
  /** Set by a chain run for each stage job (see `startChain`). */
  chain?: { parentId: string; stage: number; attempt: number };
}

/** What a chain run gets to start its stages. */
export interface ChainControl {
  /** Aborted when the chain is cancelled (by the parent card or by cancelling a stage). */
  signal: AbortSignal;
  /**
   * Queues one stage job through the normal queue and resolves when it finished (done, failed or cancelled). The
   * caller starts the next stage only after this resolved: stages never overlap.
   */
  stage(job: NewJob, meta: { stage: number; attempt: number }): Promise<AiJob>;
}

export interface NewChain {
  /** The skill that started the chain. */
  skillId: string;
  noteId: string | null;
  stages: AiChainStageInfo[];
  /** Turns the final text into the one suggestion (applied only on accept). Throwing fails the run. */
  toSuggestion?: (text: string) => AiSuggestionDraft | null;
  run(ctl: ChainControl): Promise<ChainEnd>;
}

export interface NewProposal {
  skillId: string;
  providerId: string;
  model: string;
  noteId: string;
  draft: AiSuggestionDraft;
}

export interface JobStoreOptions {
  runner: JobRunner;
  /** The gate; enqueue refuses while it is closed. */
  available: () => boolean;
}

export interface JobStore {
  getJobs(): readonly AiJob[];
  subscribe(fn: () => void): () => void;
  enqueue(job: NewJob): AiJob;
  /**
   * Starts a chain run: a parent job (no request, holds no provider slot) whose stages are queued one at a time as
   * child jobs by `n.run`. Only the final output becomes the parent's suggestion; cancelling stops the running child
   * and the parent and leaves no suggestion.
   */
  startChain(n: NewChain): AiJob;
  /**
   * Adds a finished job that carries a ready suggestion (nothing runs): the way chat text reaches a note, through the
   * same inline preview, accept (one undo step) and reject as an AI answer. Nothing is applied until the user accepts.
   */
  propose(p: NewProposal): AiJob;
  cancel(id: string): void;
  cancelAll(): void;
  /** Re-queues a failed or cancelled job with a new `seq`, clearing its output. */
  retry(id: string): void;
  /** Removes a job (a running one is cancelled first). */
  remove(id: string): void;
  /** Records the user's answer to a job's waiting suggestion (once; later answers are ignored). */
  decide(id: string, decision: AiSuggestionDecision): void;
  markSeen(id: string): void;
  isSeen(id: string): boolean;
  /** Settles when no job is queued or running (tests, shutdown). */
  idle(): Promise<void>;
}

export interface JobMirror {
  getJobs(): readonly AiJob[];
  subscribe(fn: () => void): () => void;
  /** Replaces the mirrored jobs with the owner's latest snapshot. */
  replace(jobs: readonly AiJob[]): void;
}

function listeners(): { add(fn: () => void): () => void; emit(): void } {
  const set = new Set<() => void>();
  return {
    add: (fn) => {
      set.add(fn);
      return () => set.delete(fn);
    },
    emit: () => set.forEach((fn) => fn()),
  };
}

export function createJobMirror(): JobMirror {
  let jobs: readonly AiJob[] = [];
  const subs = listeners();
  return {
    getJobs: () => jobs,
    subscribe: (fn) => subs.add(fn),
    replace(next) {
      jobs = next.map((j) => ({ ...j }));
      subs.emit();
    },
  };
}

const failure = (e: unknown): AiJobError =>
  isAiError(e)
    ? {
        kind: e.kind,
        message: e.message,
        ...(e.wait ? { wait: e.wait } : {}),
        ...(e.tokens ? { tokens: e.tokens } : {}),
      }
    : { kind: "bad-response", message: "The task failed unexpectedly." };

/** What the finished result adds to the card: the window used, a server-side cut, an answer cut at the limit. */
function resultNotes(job: AiJob, result: AiChatResult): Partial<AiJob> {
  const notices = [...(job.notices ?? [])];
  if (result.inputCut) notices.push({ kind: "server-cut", ...result.inputCut });
  if (result.stop === "max-tokens") notices.push({ kind: "length-cut" });
  return {
    ...(notices.length > 0 ? { notices } : {}),
    ...(result.contextLength === undefined ? {} : { contextLength: result.contextLength }),
  };
}

/** True when a web result has something to show (a query, a source or an error). */
const hasWebFindings = (w: AiWebResult): boolean =>
  w.queries.length > 0 || w.sources.length > 0 || w.errors.length > 0;

export function createJobStore(opts: JobStoreOptions): JobStore {
  let jobs: readonly AiJob[] = [];
  let seq = 0;
  const controllers = new Map<string, AbortController>();
  const seen = new Set<string>();
  const parsers = new Map<string, AiSuggestionParser>();
  const harnesses = new Map<string, JobHarness>();
  const running = new Set<Promise<void>>();
  const chains = new Map<string, AbortController>();
  const subs = listeners();

  const update = (id: string, patch: Partial<AiJob>): void => {
    if (patch.state) {
      const j = jobs.find((x) => x.id === id);
      log.info("ai", "job " + patch.state, {
        id,
        skill: j?.skillId,
        provider: j?.providerId,
        errorKind: (patch.error as { kind?: string } | null | undefined)?.kind,
      });
    }
    jobs = jobs.map((j) => (j.id === id ? { ...j, ...patch } : j));
    subs.emit();
  };
  const find = (id: string): AiJob | undefined => jobs.find((j) => j.id === id);

  /** Resolves with the job once it finished (or with undefined when it was removed). */
  const settled = (id: string): Promise<AiJob | undefined> =>
    new Promise((resolve) => {
      let off: () => void = () => undefined;
      const check = (): void => {
        const j = find(id);
        if (j && !isJobFinished(j)) return;
        off();
        resolve(j);
      };
      off = subs.add(check);
      check();
    });

  function start(id: string): void {
    const job = find(id);
    if (!job) return;
    const ctrl = new AbortController();
    controllers.set(id, ctrl);
    update(id, { state: "running" });
    const p = (async () => {
      try {
        const result = await opts.runner(
          job,
          ctrl.signal,
          (e) => {
            const cur = find(id);
            if (cur?.state !== "running") return;
            if (e.type === "text") update(id, { text: cur.text + e.text });
            else if (e.type === "thinking") update(id, { thinking: cur.thinking + e.text });
          },
          harnesses.get(id),
        );
        if (ctrl.signal.aborted) throw new AiError("aborted", "Cancelled.");
        const parse = parsers.get(id);
        let suggestion: AiSuggestion | null = null;
        const notes = resultNotes(find(id) ?? job, result);
        if (parse) {
          // A cut-off answer is never offered as a change to the note: it would read as complete.
          if (result.stop === "max-tokens") {
            update(id, notes);
            throw new AiError(
              "bad-response",
              t("ai.error.cutOff", "The answer was cut off at the length limit."),
            );
          }
          let draft;
          try {
            draft = parse(result);
          } catch {
            throw new AiError(
              "bad-response",
              t("ai.error.unreadableSuggestion", "The answer could not be read as a suggestion."),
            );
          }
          suggestion = draft ? suggestionFromDraft(draft, id) : null;
        }
        update(id, {
          state: "done",
          text: result.text,
          thinking: result.thinking,
          suggestion,
          decision: null,
          ...notes,
          ...(result.web && hasWebFindings(result.web) ? { web: result.web } : {}),
        });
      } catch (e) {
        const err = ctrl.signal.aborted ? new AiError("aborted", "Cancelled.") : e;
        if (find(id)) {
          if (isAiError(err) && err.kind === "aborted") update(id, { state: "cancelled" });
          else update(id, { state: "error", error: failure(err) });
        }
      } finally {
        controllers.delete(id);
        jobs = pruneFinished(jobs);
        for (const k of parsers.keys()) if (!find(k)) parsers.delete(k);
        for (const k of harnesses.keys()) if (!find(k)) harnesses.delete(k);
        subs.emit();
        pump();
      }
    })();
    running.add(p);
    void p.finally(() => running.delete(p));
  }

  function cancel(id: string): void {
    const job = find(id);
    if (!job) return;
    if (job.chain?.kind === "parent") {
      chains.get(id)?.abort(); // the run cancels its running or queued stage and ends the parent
      return;
    }
    if (job.chain?.kind === "stage") chains.get(job.chain.parentId)?.abort();
    if (job.state === "queued") {
      update(id, { state: "cancelled" });
      pump();
    } else if (job.state === "running") {
      controllers.get(id)?.abort(); // the runner ends with `aborted`, which marks the job cancelled
    }
  }

  function pump(): void {
    for (const id of selectRunnable(jobs)) start(id);
  }

  const store: JobStore = {
    getJobs: () => jobs,
    subscribe: (fn) => subs.add(fn),
    enqueue(n) {
      if (!opts.available())
        throw new AiError("config", t("ai.error.unavailable", "AI is not available."));
      seq += 1;
      const job: AiJob = {
        id: `job-${seq}`,
        seq,
        skillId: n.skillId,
        providerId: n.providerId,
        model: n.model,
        noteId: n.noteId,
        state: "queued",
        text: "",
        thinking: "",
        sent: n.request,
        error: null,
        suggestion: null,
        decision: null,
        ...(n.notices ? { notices: n.notices } : {}),
        ...(n.part ? { part: n.part } : {}),
        ...(n.chain ? { chain: { kind: "stage" as const, ...n.chain } } : {}),
        ...(!n.toSuggestion && !n.chain && !n.harness ? { continuable: true } : {}),
      };
      if (n.toSuggestion) parsers.set(job.id, n.toSuggestion);
      if (n.harness) harnesses.set(job.id, n.harness);
      jobs = [...jobs, job];
      subs.emit();
      pump();
      return find(job.id) ?? job;
    },
    startChain(n) {
      if (!opts.available())
        throw new AiError("config", t("ai.error.unavailable", "AI is not available."));
      seq += 1;
      const id = `job-${seq}`;
      const ctrl = new AbortController();
      chains.set(id, ctrl);
      jobs = [
        ...jobs,
        {
          id,
          seq,
          skillId: n.skillId,
          providerId: "",
          model: "",
          noteId: n.noteId,
          state: "running",
          text: "",
          thinking: "",
          sent: null,
          error: null,
          suggestion: null,
          decision: null,
          chain: { kind: "parent", stages: n.stages, children: [] },
        },
      ];
      subs.emit();
      const ctl: ChainControl = {
        signal: ctrl.signal,
        async stage(job, meta) {
          // A stage is a normal job (one running per provider); it starts only after the previous one finished.
          const parent = find(id);
          const cancelled = (j: AiJob | undefined): AiJob =>
            j ?? ({ state: "cancelled" } as unknown as AiJob);
          if (ctrl.signal.aborted || !parent) return cancelled(undefined);
          const child = store.enqueue({ ...job, chain: { parentId: id, ...meta } });
          const kids = parent.chain?.kind === "parent" ? parent.chain.children : [];
          if (parent.chain?.kind === "parent")
            update(id, {
              chain: { ...parent.chain, children: [...kids, { jobId: child.id, ...meta }] },
            });
          const onAbort = (): void => cancel(child.id);
          ctrl.signal.addEventListener("abort", onAbort, { once: true });
          try {
            return cancelled(await settled(child.id));
          } finally {
            ctrl.signal.removeEventListener("abort", onAbort);
          }
        },
      };
      const p = (async () => {
        try {
          const end = await n.run(ctl);
          const cur = find(id);
          if (!cur) return;
          if (ctrl.signal.aborted || end.kind === "cancelled") update(id, { state: "cancelled" });
          else if (end.kind === "error")
            update(id, { state: "error", error: { kind: "bad-response", message: end.message } });
          else if (end.kind === "stopped")
            update(id, {
              state: "done",
              text: end.text,
              chain:
                cur.chain?.kind === "parent"
                  ? { ...cur.chain, stopped: { stage: end.stage, issues: end.issues } }
                  : cur.chain,
            });
          else {
            let suggestion: AiSuggestion | null = null;
            const draft = n.toSuggestion?.(end.text) ?? null;
            if (draft) suggestion = suggestionFromDraft(draft, id);
            update(id, { state: "done", text: end.text, suggestion, decision: null });
          }
        } catch (e) {
          if (find(id))
            update(
              id,
              ctrl.signal.aborted ? { state: "cancelled" } : { state: "error", error: failure(e) },
            );
        } finally {
          chains.delete(id);
          jobs = pruneFinished(jobs);
          subs.emit();
        }
      })();
      running.add(p);
      void p.finally(() => running.delete(p));
      return find(id)!;
    },
    propose(p) {
      if (!opts.available())
        throw new AiError("config", t("ai.error.unavailable", "AI is not available."));
      seq += 1;
      const id = `job-${seq}`;
      const job: AiJob = {
        id,
        seq,
        skillId: p.skillId,
        providerId: p.providerId,
        model: p.model,
        noteId: p.noteId,
        state: "done",
        text: "",
        thinking: "",
        sent: null,
        error: null,
        suggestion: suggestionFromDraft(p.draft, id),
        decision: null,
      };
      jobs = [...jobs, job];
      subs.emit();
      return job;
    },
    cancel,
    cancelAll() {
      for (const j of [...jobs]) cancel(j.id);
    },
    retry(id) {
      const job = find(id);
      if (job?.chain) return; // a chain is run again from the start, never one stage on its own
      if (!job || (job.state !== "error" && job.state !== "cancelled")) return;
      seq += 1;
      seen.delete(id);
      const kept = (job.notices ?? []).filter((n) => n.kind === "input-cut");
      update(id, {
        seq,
        state: "queued",
        text: "",
        thinking: "",
        error: null,
        suggestion: null,
        decision: null,
        notices: kept,
      });
      pump();
    },
    remove(id) {
      const job = find(id);
      if (!job) return;
      if (!isJobFinished(job)) cancel(id);
      const kids = new Set(
        job.chain?.kind === "parent" ? job.chain.children.map((c) => c.jobId) : [],
      );
      jobs = jobs.filter((j) => j.id !== id && !kids.has(j.id));
      seen.delete(id);
      parsers.delete(id);
      subs.emit();
      pump();
    },
    decide(id, decision) {
      const job = find(id);
      if (job?.suggestion && job.decision === null) update(id, { decision });
    },
    markSeen(id) {
      if (find(id)) seen.add(id);
    },
    isSeen: (id) => seen.has(id),
    async idle() {
      while (running.size > 0) await Promise.allSettled([...running]);
    },
  };
  return store;
}
