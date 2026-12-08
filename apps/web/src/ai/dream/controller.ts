// The Dreaming controller of this window: the state of the Ideas tab and its actions, wired to the app's notes, the
// job queue and the proposals database. Nothing runs by itself: a run starts from the "Look for ideas" button.
import { useEffect, useState } from "preact/hooks";
import {
  fallbackInputChars,
  formatDateTime,
  inputRoom,
  isDreamLocked,
  modelParamsFor,
  noteBody,
  parseNote,
  roomChars,
  updateMetadata,
  type AiProviderConfig,
  type DreamCandidateNote,
  type DreamNote,
  type DreamPromptStyle,
  type DreamRunReport,
  type DreamSpan,
  type NoteRecord,
} from "@postapad/core";
import { getLang, t } from "../../i18n";
import {
  allEntries,
  flushPending,
  getBackend,
  getEntry,
  getText,
  moveNote,
  openNote,
  refreshNote,
  restoreNote,
  saveText,
  trashNote,
} from "../../notes/store";
import { getLabelDefs } from "../../labels/store";
import { names } from "../../profiles/active";
import { showToast } from "../../shell/toast";
import { usableWebMode } from "../web-mode";
import { aiSettings } from "../gate";
import { getAiRuntime } from "../panel/host";
import { contextFor, resolveTarget } from "../panel/start";
import { acceptDream, undoDream, type DreamAcceptDeps, type DreamStoredNote } from "./accept";
import {
  executeDream,
  prepareDream,
  type DreamPlan,
  type DreamProgress,
  type DreamRunDeps,
  type DreamRunOptions,
} from "./run";
import { createIdbDreamStore, openDreamDb, type DreamRecord, type DreamStore } from "./store";
import type { DreamActions, DreamCardNotice, DreamPhase, DreamView } from "./protocol";
import { requestReveal } from "../../editor/reveal";
import { bodyToView } from "../chat/host";

export type { DreamCardNotice, DreamPhase } from "./protocol";

export interface DreamViewState {
  phase: DreamPhase;
  options: DreamRunOptions;
  plan: DreamPlan | null;
  progress: DreamProgress | null;
  report: DreamRunReport | null;
  error: string | null;
  cancelled: boolean;
  /** Where the run would go (provider name and model), or null when none is set up. */
  target: { providerId: string; name: string; model: string } | null;
  webAvailable: boolean;
  records: DreamRecord[];
  notices: Record<string, DreamCardNotice>;
  busy: ReadonlySet<string>;
  /** The saved ideas were read once (until then the tab does not say "no ideas"). */
  loaded: boolean;
}

const initial = (): DreamViewState => ({
  phase: "idle",
  options: { scope: { kind: "all" }, allowAdditions: false, useWeb: false },
  plan: null,
  progress: null,
  report: null,
  error: null,
  cancelled: false,
  target: null,
  webAvailable: false,
  records: [],
  notices: {},
  busy: new Set(),
  loaded: false,
});

let state = initial();
const listeners = new Set<() => void>();
let abort: AbortController | null = null;
let store: Promise<DreamStore> | null = null;

const publish = (patch: Partial<DreamViewState>): void => {
  state = { ...state, ...patch };
  listeners.forEach((fn) => fn());
};

export const getDreamState = (): DreamViewState => state;

/** Follows every change of the state (the panel window's mirror); returns the unsubscribe. */
export function subscribeDream(fn: () => void): () => void {
  listeners.add(fn);
  return () => void listeners.delete(fn);
}

/** What the Ideas tab shows, as plain data (the same for the docked tab and the panel window's copy). */
export function dreamView(st: DreamViewState = state): DreamView {
  return {
    phase: st.phase,
    options: st.options,
    preview: st.plan?.preview ?? null,
    progress: st.progress ? { done: st.progress.done, total: st.progress.total } : null,
    report: st.report,
    error: st.error,
    cancelled: st.cancelled,
    target: st.target,
    webAvailable: st.webAvailable,
    records: st.records,
    notices: st.notices,
    busy: [...st.busy],
    groups: groupList(),
    labels: labelNames(),
    loaded: st.loaded,
  };
}

export function useDreamState(): DreamViewState {
  const [, set] = useState(0);
  useEffect(() => {
    const fn = (): void => set((x) => x + 1);
    listeners.add(fn);
    fn();
    return () => void listeners.delete(fn);
  }, []);
  return state;
}

/** The proposals database of this profile, opened when Dreaming is first used (never while it is off). */
function dreamStore(): Promise<DreamStore> {
  store ??= openDreamDb(names().aiDreamDb).then(createIdbDreamStore);
  return store;
}

// ---- the app's notes ----

async function readAll(): Promise<DreamCandidateNote[]> {
  const entries = allEntries().filter((e) => e.trashedAt === null);
  const out: DreamCandidateNote[] = [];
  const b = getBackend();
  for (let i = 0; i < entries.length; i += 100) {
    const chunk = entries.slice(i, i + 100);
    const recs = await b.readMany(chunk.map((e) => e.id));
    chunk.forEach((e, k) => {
      const rec = recs[k];
      if (!rec) return;
      const parsed = parseNote(rec.text);
      // A read-only note is never rewritten and a code note has no labels or links: neither is a candidate.
      if (isDreamLocked(parsed)) return;
      out.push({
        id: e.id,
        title: e.untitled ? "" : e.title,
        group: e.group,
        body: parsed.source.body,
        updated: new Date(e.modified).toISOString(),
        due: parsed.metadata.known.due ?? null,
        trashed: false,
      });
    });
  }
  return out;
}

async function readStored(id: string): Promise<DreamStoredNote | null> {
  let rec: NoteRecord;
  try {
    rec = await getBackend().read(id);
  } catch {
    return null;
  }
  const e = getEntry(id.toUpperCase());
  const parsed = parseNote(rec.text);
  const note: DreamNote = {
    id: rec.id,
    title: e && !e.untitled ? e.title : "",
    group: rec.group,
    body: parsed.source.body,
    locked: isDreamLocked(parsed),
  };
  return { note, text: rec.text, rev: rec.rev, trashed: rec.trashedAt !== null };
}

async function readCurrent(ids: readonly string[]): Promise<Map<string, DreamNote | null>> {
  const out = new Map<string, DreamNote | null>();
  for (const id of ids) {
    const s = await readStored(id);
    out.set(id.toUpperCase(), s && !s.trashed ? s.note : null);
  }
  return out;
}

function groupList(): string[] {
  const set = new Set<string>();
  for (const e of allEntries()) {
    if (e.trashedAt !== null || e.group === "") continue;
    const parts = e.group.split("/");
    for (let i = 1; i <= parts.length; i++) set.add(parts.slice(0, i).join("/"));
  }
  return [...set].sort();
}

const labelNames = (): string[] => getLabelDefs().map((l) => l.name);

export function dreamGroups(): string[] {
  return groupList();
}
export function dreamLabels(): string[] {
  return labelNames();
}

function acceptDeps(): DreamAcceptDeps {
  return {
    flush: async (ids) => {
      for (const id of ids) await flushPending(id);
    },
    read: readStored,
    saveRevision: async (id) =>
      (await getBackend().saveRevision(id, { reason: "before-ai" })).revision.id,
    write: (id, text, rev) => saveText(id, text, rev),
    trash: async (id) => {
      await trashNote(id);
    },
    untrash: (id) => restoreNote(id),
    move: (id, group) => moveNote(id, group),
    restoreRevision: async (id, revisionId, expectedRev) => {
      await getBackend().restoreRevision(id, revisionId, { expectedRev });
      await refreshNote(id);
    },
    stamp: (text) => {
      try {
        return updateMetadata(text, { updated: formatDateTime(new Date()) });
      } catch {
        return text;
      }
    },
    now: () => Date.now(),
  };
}

// ---- the run ----

interface Resolved {
  deps: DreamRunDeps;
  name: string;
}

async function resolveRun(useWeb: boolean): Promise<Resolved | { error: string }> {
  const ai = aiSettings();
  const rt = getAiRuntime();
  if (!rt) return { error: t("ai.dream.noAi", "Turn on AI and choose a provider first.") };
  const target = resolveTarget(ai, {
    skillId: "dream",
    prompt: "",
    context: { noteId: null, text: "" },
  });
  const provider: AiProviderConfig | undefined = target
    ? ai.providers.find((p) => p.id === target.providerId)
    : undefined;
  if (!target || !provider)
    return { error: t("ai.dream.noModel", "Choose a default provider and model for AI first.") };
  const params = modelParamsFor(ai, target.providerId, target.model);
  const style: DreamPromptStyle = provider.kind === "anthropic" ? "full" : "compact";
  const room = inputRoom(
    provider.kind,
    params,
    await contextFor(target),
    "",
    fallbackInputChars(provider),
  );
  const web = useWeb ? usableWebMode(ai, provider.kind) : null;
  const store = await dreamStore();
  return {
    name: provider.name,
    deps: {
      settings: () => aiSettings().dream,
      jobs: rt.jobs,
      store,
      now: () => Date.now(),
      readAll,
      readCurrent,
      labels: labelNames,
      groups: groupList,
      target: { providerId: target.providerId, model: target.model, style },
      params,
      roomChars: roomChars(room),
      web,
      maxWebSearches: ai.web.maxSearches,
      language: getLang() === "ko" ? "Korean" : "English",
    },
  };
}

function sampleTarget(): DreamViewState["target"] {
  const ai = aiSettings();
  const target = resolveTarget(ai, {
    skillId: "dream",
    prompt: "",
    context: { noteId: null, text: "" },
  });
  const provider = target && ai.providers.find((p) => p.id === target.providerId);
  return target && provider
    ? { providerId: target.providerId, name: provider.name, model: target.model }
    : null;
}

function webAvailable(): boolean {
  const ai = aiSettings();
  const target = sampleTarget();
  const kind = ai.providers.find((p) => p.id === target?.providerId)?.kind;
  return kind !== undefined && usableWebMode(ai, kind) !== null;
}

/** Loads the saved proposals and the target (call when the Ideas tab is shown). */
export async function loadDream(): Promise<void> {
  publish({ target: sampleTarget(), webAvailable: webAvailable() });
  try {
    publish({ records: await (await dreamStore()).list(), loaded: true });
  } catch {
    publish({
      error: t("ai.dream.loadFailed", "The saved ideas could not be read."),
      loaded: true,
    });
  }
}

export function setDreamOptions(patch: Partial<DreamRunOptions>): void {
  publish({ options: { ...state.options, ...patch } });
}

/** Step 1: find the candidates and show what a run would send. Nothing is sent yet. */
export async function prepareDreamRun(): Promise<void> {
  if (state.phase === "preparing" || state.phase === "running") return;
  publish({ phase: "preparing", error: null, report: null, cancelled: false });
  const r = await resolveRun(state.options.useWeb);
  if ("error" in r) {
    publish({ phase: "idle", error: r.error });
    return;
  }
  try {
    const plan = await prepareDream(r.deps, state.options);
    if (plan.preview.requests === 0) {
      publish({
        phase: "idle",
        error: t("ai.dream.nothing", "Nothing worth a look in these notes right now."),
      });
      return;
    }
    publish({
      phase: "preview",
      plan,
      target: { ...(sampleTarget() ?? { providerId: "", name: r.name, model: "" }) },
    });
  } catch {
    publish({ phase: "idle", error: t("ai.dream.prepareFailed", "The notes could not be read.") });
  }
}

export function cancelDreamPreview(): void {
  if (state.phase === "preview") publish({ phase: "idle", plan: null });
}

/** Step 2: the user pressed Run. */
export async function startDreamRun(): Promise<void> {
  const plan = state.plan;
  if (state.phase !== "preview" || !plan) return;
  const r = await resolveRun(plan.options.useWeb);
  if ("error" in r) {
    publish({ phase: "idle", error: r.error });
    return;
  }
  abort = new AbortController();
  publish({ phase: "running", progress: null });
  try {
    const out = await executeDream(r.deps, plan, abort.signal, (progress) => publish({ progress }));
    publish({
      phase: "done",
      plan: null,
      report: out.report,
      error: out.error,
      cancelled: out.cancelled,
      records: await (await dreamStore()).list(),
    });
  } catch {
    publish({
      phase: "idle",
      plan: null,
      error: t("ai.dream.failed", "The run stopped unexpectedly."),
    });
  } finally {
    abort = null;
  }
}

export function cancelDreamRun(): void {
  abort?.abort();
}

export function closeDreamReport(): void {
  if (state.phase === "done") publish({ phase: "idle", report: null });
}

// ---- cards ----

const withBusy = async (fp: string, fn: () => Promise<void>): Promise<void> => {
  if (state.busy.has(fp)) return;
  publish({ busy: new Set([...state.busy, fp]) });
  try {
    await fn();
  } finally {
    const next = new Set(state.busy);
    next.delete(fp);
    publish({ busy: next });
  }
};

const setNotice = (fp: string, n: DreamCardNotice | null): void => {
  const next = Object.fromEntries(Object.entries(state.notices).filter(([k]) => k !== fp));
  if (n !== null) next[fp] = n;
  publish({ notices: next });
};

const replaceRecord = (rec: DreamRecord): void =>
  publish({ records: state.records.map((r) => (r.fingerprint === rec.fingerprint ? rec : r)) });

async function drop(fp: string): Promise<void> {
  await (await dreamStore()).remove(fp);
  publish({ records: state.records.filter((r) => r.fingerprint !== fp) });
}

/** Accept: a revision of every touched note first, then the change. Nothing else ever changes a note. */
export function acceptDreamCard(fp: string): Promise<void> {
  return withBusy(fp, async () => {
    const rec = state.records.find((r) => r.fingerprint === fp);
    if (rec?.state !== "open") return;
    setNotice(fp, null);
    // A reminder writes nothing: accepting it only clears the card.
    if (rec.proposal.change.action === "remind") return drop(fp);
    const res = await acceptDream(rec, acceptDeps());
    if (!res.ok) {
      setNotice(fp, res.reason);
      return;
    }
    try {
      await (await dreamStore()).put([res.record]);
    } catch {
      showToast(
        t(
          "ai.dream.saveFailed",
          "The change was made, but the undo information could not be saved.",
        ),
      );
    }
    replaceRecord(res.record);
  });
}

export function undoDreamCard(fp: string): Promise<void> {
  return withBusy(fp, async () => {
    const rec = state.records.find((r) => r.fingerprint === fp);
    if (rec?.state !== "accepted") return;
    const res = await undoDream(rec, acceptDeps());
    if (res.result !== "ok") {
      setNotice(fp, res.result);
      return;
    }
    await (await dreamStore()).put([res.record]);
    setNotice(fp, null);
    replaceRecord(res.record);
  });
}

/** Reject: the card goes, nothing was written to any note. */
export const rejectDreamCard = (fp: string): Promise<void> => withBusy(fp, () => drop(fp));

/** "Not again": the same proposal is not raised again in later runs. */
export const notAgainDreamCard = (fp: string): Promise<void> =>
  withBusy(fp, async () => {
    await (await dreamStore()).suppress(fp);
    await drop(fp);
  });

/** Clears an accepted card from the list (its undo is no longer wanted). */
export const dismissDreamCard = (fp: string): Promise<void> => withBusy(fp, () => drop(fp));

/** Opens a note in this window with the quoted span selected. */
export async function openDreamSpan(span: DreamSpan): Promise<void> {
  const id = span.noteId.toUpperCase();
  try {
    const body = noteBody((await getText(id)).text);
    requestReveal({
      id,
      line: 0,
      range: { from: bodyToView(body, span.from), to: bodyToView(body, span.to) },
    });
  } catch {
    // The note is gone: opening it below says so.
  }
  await openNote(id);
}

const CARD_ACTIONS = {
  accept: acceptDreamCard,
  undo: undoDreamCard,
  reject: rejectDreamCard,
  "not-again": notAgainDreamCard,
  dismiss: dismissDreamCard,
} as const;

/** The tab's actions in the main window: the controller itself (the panel window's intents end here too). */
export const dreamActions: DreamActions = {
  start: () => void loadDream(),
  setOptions: (options) => setDreamOptions(options),
  prepare: () => void prepareDreamRun(),
  run: () => void startDreamRun(),
  cancelPreview: cancelDreamPreview,
  stop: cancelDreamRun,
  closeReport: closeDreamReport,
  card: (call, fp) => void CARD_ACTIONS[call](fp),
  open: (span) => void openDreamSpan(span),
};

export function resetDreamForTests(): void {
  state = initial();
  store = null;
  listeners.clear();
}
