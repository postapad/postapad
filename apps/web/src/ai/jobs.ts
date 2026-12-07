// Job store (J-1..J-5): the main window is the only writer; other windows render a read-only mirror. Order is `seq`,
// never timing-based. Starting a job is always a caller's explicit action; nothing runs by itself except the next
// queued job of a provider once its previous job ended.
import {
  AiError,
  isAiError,
  isJobFinished,
  pruneFinished,
  selectRunnable,
  type AiChatRequest,
  type AiChatResult,
  type AiJob,
  type AiJobError,
  type AiJobNotice,
  type AiStreamEvent,
  type AiSuggestion,
  type AiSuggestionDecision,
  type AiSuggestionDraft,
  type AiSuggestionParser,
  suggestionFromDraft,
} from "@postapad/core";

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

export function createJobStore(opts: JobStoreOptions): JobStore {
  let jobs: readonly AiJob[] = [];
  let seq = 0;
  const controllers = new Map<string, AbortController>();
  const seen = new Set<string>();
  const parsers = new Map<string, AiSuggestionParser>();
  const harnesses = new Map<string, JobHarness>();
  const running = new Set<Promise<void>>();
  const subs = listeners();

  const update = (id: string, patch: Partial<AiJob>): void => {
    jobs = jobs.map((j) => (j.id === id ? { ...j, ...patch } : j));
    subs.emit();
  };
  const find = (id: string): AiJob | undefined => jobs.find((j) => j.id === id);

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
            throw new AiError("bad-response", "The answer was cut off at the length limit.");
          }
          let draft;
          try {
            draft = parse(result);
          } catch {
            throw new AiError("bad-response", "The answer could not be read as a suggestion.");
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

  return {
    getJobs: () => jobs,
    subscribe: (fn) => subs.add(fn),
    enqueue(n) {
      if (!opts.available()) throw new AiError("config", "AI is not available.");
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
        ...(!n.toSuggestion && !n.harness ? { continuable: true } : {}),
      };
      if (n.toSuggestion) parsers.set(job.id, n.toSuggestion);
      if (n.harness) harnesses.set(job.id, n.harness);
      jobs = [...jobs, job];
      subs.emit();
      pump();
      return find(job.id) ?? job;
    },
    propose(p) {
      if (!opts.available()) throw new AiError("config", "AI is not available.");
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
      jobs = jobs.filter((j) => j.id !== id);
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
}
