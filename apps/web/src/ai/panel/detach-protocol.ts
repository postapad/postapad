// The AI panel in a window of its own (`?view=ai`): its address and the messages it trades with the main window over
// the windows channel. Pure (unit-tested). The main window owns the jobs (one writer); the panel window shows a copy
// and sends the user's clicks back. Jobs travel as a numbered stream of changes: a full list first, then only the
// jobs that changed. A window that sees a gap in the numbers asks for the full list again.
import {
  AI_JOB_STATES,
  aiParamSpec,
  normalizeWebResult,
  type AiJob,
  type AiParamKey,
} from "@postapad/core";
import {
  parseChatCall,
  parseChatReply,
  parseChatState,
  type ChatCall,
  type ChatReply,
} from "../chat/protocol";
import type { ChatViewState } from "../chat/types";
import { parseDreamCall, parseDreamView, type DreamCall, type DreamView } from "../dream/protocol";
import { activeProfileId, isDefaultProfile } from "../../profiles/active";

/** Whether the address asks for the AI panel window. */
export const isAiPanelWindowSearch = (search: string): boolean =>
  new URLSearchParams(search).get("view") === "ai";

/** The address of the AI panel window, relative to the app's base address `base`. */
export function aiPanelWindowUrl(base: string): string {
  const u = new URL(base);
  u.search = "";
  u.hash = "";
  u.searchParams.set("view", "ai");
  if (!isDefaultProfile()) u.searchParams.set("profile", activeProfileId());
  return u.toString();
}

export const AI_WINDOW_SIZE = { w: 440, h: 720 } as const;

/** What the user did in the panel window; the main window carries it out. */
export type AiPanelAction =
  | {
      act: "accept" | "reject" | "cancel" | "retry" | "remove" | "run-plain" | "continue";
      jobId: string;
    }
  | { act: "accept-title"; jobId: string; title: string }
  /** A job card's "Open AI settings": the model settings, at `field`, for the job's provider (and its model). */
  | { act: "open-params"; jobId: string; field: AiParamKey; model: boolean }
  | { act: "seen"; jobIds: string[] }
  /** A click in the Chat tab; `id` numbers the call so its answer (send, insert, save) can be matched. */
  | { act: "chat"; id: number; call: ChatCall }
  /** A click in the Ideas tab: an intent the main window carries out (see dream/protocol.ts). */
  | { act: "dream"; call: DreamCall }
  | { act: "ask" | "cancel-all" | "clear-finished" };

export interface AiJobsUpdate {
  /** Increases by one per update of one main window; a full update may start a new count. */
  rev: number;
  /** True: `changed` is every job (start over); false: only the jobs that changed since `rev - 1`. */
  full: boolean;
  /** Every job id, in the owner's order. */
  order: string[];
  changed: AiJob[];
  /** Finished jobs the user has not looked at yet. */
  unseen: string[];
  /** Titles of the notes the jobs mention (empty title: untitled). */
  titles: Record<string, string>;
}

export type AiPanelMessage =
  /** Panel window → main: it is open (holds its lock) and wants the full list. */
  | { kind: "hello" }
  /** Panel window → main. */
  | { kind: "action"; action: AiPanelAction }
  /** Main → panel window. */
  | ({ kind: "jobs" } & AiJobsUpdate)
  /** Main → panel window: the user's edited and own skills (read-only copy; the main window owns the files). */
  | { kind: "skills"; files: { id: string; text: string }[] }
  /** Main → panel window: the chat view state (a whole snapshot; `rev` only grows). */
  | { kind: "chats"; rev: number; full: boolean; state: ChatViewState }
  /** Main → panel window: what the Ideas tab shows (a whole snapshot; `rev` only grows, `full` starts over). */
  | { kind: "dream"; rev: number; full: boolean; view: DreamView }
  /** Main → panel window: the answer to the chat call numbered `id`. */
  | { kind: "chat-reply"; id: number; reply: ChatReply }
  /** Main → panel window: a message the main window showed for one of the window's actions. */
  | { kind: "toast"; text: string }
  /** Main → panel window: the main window is going away (reload or close); wait for it. */
  | { kind: "main-gone" }
  /** Main → panel window: close (the panel moved back, or AI was turned off). */
  | { kind: "close" }
  /** Main → panel window: come to the front. */
  | { kind: "focus" };

const JOB_ACTS = [
  "accept",
  "reject",
  "cancel",
  "retry",
  "remove",
  "run-plain",
  "continue",
] as const;
const PLAIN_ACTS = ["ask", "cancel-all", "clear-finished"] as const;
const MAX_TEXT = 4000;

const isStr = (v: unknown): v is string => typeof v === "string";
const isObj = (v: unknown): v is Record<string, unknown> =>
  typeof v === "object" && v !== null && !Array.isArray(v);
const strArray = (v: unknown): v is string[] => Array.isArray(v) && v.every(isStr);
const oneOf = <T extends string>(list: readonly T[], v: unknown): v is T =>
  isStr(v) && (list as readonly string[]).includes(v);

function isSuggestion(v: unknown): boolean {
  if (v === null) return true;
  if (!isObj(v) || !isStr(v.id) || !isStr(v.jobId)) return false;
  switch (v.kind) {
    case "text-edit":
      return isStr(v.noteId) && isStr(v.base) && Array.isArray(v.edits);
    case "labels":
      return (
        isStr(v.noteId) &&
        strArray(v.add) &&
        strArray(v.remove) &&
        (v.move === undefined || isStr(v.move))
      );
    case "links":
      return (
        Array.isArray(v.links) &&
        v.links.every(
          (l) =>
            isObj(l) &&
            isStr(l.fromNoteId) &&
            isStr(l.toNoteId) &&
            isStr(l.anchor) &&
            isStr(l.reason),
        )
      );
    case "new-note":
      return isStr(v.title) && isStr(v.body);
    case "title":
      return isStr(v.noteId) && isStr(v.base) && strArray(v.titles);
    case "text":
      return isStr(v.text);
    default:
      return false;
  }
}

function isSent(v: unknown): boolean {
  if (v === null) return true;
  return (
    isObj(v) &&
    Array.isArray(v.messages) &&
    v.messages.every((m) => isObj(m) && isStr(m.role) && isStr(m.content))
  );
}

/** A chain marker, when the fields the panel reads have the right type. */
function isChain(v: unknown): boolean {
  if (!isObj(v)) return false;
  if (v.kind === "stage") return isStr(v.parentId) && typeof v.stage === "number";
  if (v.kind !== "parent" || !Array.isArray(v.stages) || !Array.isArray(v.children)) return false;
  const stagesOk = v.stages.every(
    (s) => isObj(s) && isStr(s.skillId) && isStr(s.providerId) && isStr(s.model) && isStr(s.role),
  );
  const kidsOk = v.children.every(
    (c) =>
      isObj(c) && isStr(c.jobId) && typeof c.stage === "number" && typeof c.attempt === "number",
  );
  const stop = v.stopped;
  const stopOk =
    stop === undefined ||
    (isObj(stop) &&
      typeof stop.stage === "number" &&
      Array.isArray(stop.issues) &&
      stop.issues.every((i) => isObj(i) && isStr(i.quote) && isStr(i.problem)));
  return stagesOk && kidsOk && stopOk;
}

/** The job, when every field the panel reads has the right type. */
export function isAiJob(v: unknown): v is AiJob {
  if (!isObj(v)) return false;
  return (
    isStr(v.id) &&
    typeof v.seq === "number" &&
    Number.isFinite(v.seq) &&
    isStr(v.skillId) &&
    isStr(v.providerId) &&
    isStr(v.model) &&
    (v.noteId === null || isStr(v.noteId)) &&
    oneOf(AI_JOB_STATES, v.state) &&
    isStr(v.text) &&
    isStr(v.thinking) &&
    isSent(v.sent) &&
    (v.error === null || (isObj(v.error) && isStr(v.error.kind) && isStr(v.error.message))) &&
    isSuggestion(v.suggestion) &&
    (v.chain === undefined || isChain(v.chain)) &&
    (v.decision === null || v.decision === "accepted" || v.decision === "rejected")
  );
}

/** The job with its web findings rebuilt from known fields (only http(s) addresses survive), or without them. */
function cleanJobWeb(j: AiJob): AiJob {
  if (j.web === undefined) return j;
  const { web: raw, ...rest } = j;
  const web = normalizeWebResult(raw);
  return web ? { ...rest, web } : rest;
}

function parseAction(v: unknown): AiPanelAction | null {
  if (!isObj(v)) return null;
  if (oneOf(JOB_ACTS, v.act)) return isStr(v.jobId) ? { act: v.act, jobId: v.jobId } : null;
  if (v.act === "accept-title") {
    return isStr(v.jobId) && isStr(v.title) && v.title.length <= MAX_TEXT
      ? { act: "accept-title", jobId: v.jobId, title: v.title }
      : null;
  }
  if (v.act === "open-params") {
    return isStr(v.jobId) &&
      isStr(v.field) &&
      aiParamSpec(v.field as AiParamKey) !== undefined &&
      typeof v.model === "boolean"
      ? { act: "open-params", jobId: v.jobId, field: v.field as AiParamKey, model: v.model }
      : null;
  }
  if (v.act === "chat") {
    const call = parseChatCall(v.call);
    return call && typeof v.id === "number" && Number.isSafeInteger(v.id)
      ? { act: "chat", id: v.id, call }
      : null;
  }
  if (v.act === "dream") {
    const call = parseDreamCall(v.call);
    return call ? { act: "dream", call } : null;
  }
  if (v.act === "seen") return strArray(v.jobIds) ? { act: "seen", jobIds: v.jobIds } : null;
  if (oneOf(PLAIN_ACTS, v.act)) return { act: v.act };
  return null;
}

const MAX_SKILL_FILES = 200;
const MAX_SKILL_TEXT = 200_000;

/** A message of the AI panel window protocol, or null when anything in it is not valid. */
export function parseAiPanelMessage(v: unknown): AiPanelMessage | null {
  if (!isObj(v)) return null;
  switch (v.kind) {
    case "hello":
    case "main-gone":
    case "close":
    case "focus":
      return { kind: v.kind };
    case "toast":
      return isStr(v.text) && v.text.length <= MAX_TEXT ? { kind: "toast", text: v.text } : null;
    case "action": {
      const action = parseAction(v.action);
      return action ? { kind: "action", action } : null;
    }
    case "skills": {
      if (!Array.isArray(v.files) || v.files.length > MAX_SKILL_FILES) return null;
      const files: { id: string; text: string }[] = [];
      for (const f of v.files as unknown[]) {
        if (!isObj(f) || !isStr(f.id) || !isStr(f.text)) return null;
        if (f.id.length > 40 || f.text.length > MAX_SKILL_TEXT) return null;
        files.push({ id: f.id, text: f.text });
      }
      return { kind: "skills", files };
    }
    case "chats": {
      if (typeof v.rev !== "number" || !Number.isSafeInteger(v.rev) || typeof v.full !== "boolean")
        return null;
      const state = parseChatState(v.state);
      return state ? { kind: "chats", rev: v.rev, full: v.full, state } : null;
    }
    case "dream": {
      if (typeof v.rev !== "number" || !Number.isSafeInteger(v.rev) || typeof v.full !== "boolean")
        return null;
      const view = parseDreamView(v.view);
      return view ? { kind: "dream", rev: v.rev, full: v.full, view } : null;
    }
    case "chat-reply": {
      const reply = parseChatReply(v.reply);
      return reply && typeof v.id === "number" && Number.isSafeInteger(v.id)
        ? { kind: "chat-reply", id: v.id, reply }
        : null;
    }
    case "jobs": {
      if (typeof v.rev !== "number" || !Number.isSafeInteger(v.rev) || typeof v.full !== "boolean")
        return null;
      if (!strArray(v.order) || !strArray(v.unseen) || !Array.isArray(v.changed)) return null;
      if (!v.changed.every(isAiJob)) return null;
      if (!isObj(v.titles) || !Object.values(v.titles).every(isStr)) return null;
      return {
        kind: "jobs",
        rev: v.rev,
        full: v.full,
        order: v.order,
        changed: v.changed.map(cleanJobWeb),
        unseen: v.unseen,
        titles: v.titles as Record<string, string>,
      };
    }
    default:
      return null;
  }
}

// ---- the job stream ----

/** The owner's side: what changed since the jobs it sent last (`last`, by id). Updates `last`. */
export function jobsChange(
  jobs: readonly AiJob[],
  last: Map<string, AiJob>,
  full: boolean,
): { order: string[]; changed: AiJob[] } {
  const changed = full ? [...jobs] : jobs.filter((j) => last.get(j.id) !== j);
  last.clear();
  for (const j of jobs) last.set(j.id, j);
  return { order: jobs.map((j) => j.id), changed };
}

/** The panel window's copy of the jobs. */
export interface JobsCopy {
  rev: number | null;
  byId: Map<string, AiJob>;
  jobs: AiJob[];
}

export const emptyJobsCopy = (): JobsCopy => ({ rev: null, byId: new Map(), jobs: [] });

/**
 * The copy after an update, or "resync" when an update was missed (the window then asks for the full list and keeps
 * its copy until it arrives). A full update is always taken.
 */
export function applyJobsUpdate(copy: JobsCopy, u: AiJobsUpdate): JobsCopy | "resync" {
  if (!u.full && (copy.rev === null || u.rev !== copy.rev + 1)) return "resync";
  const byId = new Map<string, AiJob>(u.full ? [] : copy.byId);
  for (const j of u.changed) byId.set(j.id, j);
  const jobs: AiJob[] = [];
  for (const id of u.order) {
    const j = byId.get(id);
    if (!j) return "resync"; // an id the window never received
    jobs.push(j);
  }
  // Only the jobs still listed are kept.
  const kept = new Map(jobs.map((j) => [j.id, j]));
  return { rev: u.rev, byId: kept, jobs };
}

/** The note ids a job's suggestion mentions (for their titles). */
export function noteIdsOf(job: AiJob): string[] {
  const s = job.suggestion;
  if (!s) return [];
  switch (s.kind) {
    case "text-edit":
    case "labels":
      return [s.noteId];
    case "links":
      return s.links.flatMap((l) => [l.fromNoteId, l.toNoteId]);
    default:
      return [];
  }
}
