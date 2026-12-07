// AI chat: records, request building, citations and the transcript. Pure (no DOM, Node or Electron) and
// language independent: every text here is fixed English code, never `t()`. Storage and UI live in apps/web.
import { isUlid } from "../format/ulid";
import { formatNoteLink } from "../links/syntax";
import { applyModelParams } from "./params";
import { estimateTokens, fitChars, type InputRoom } from "./context";
import { normalizeQuote, parseCitations } from "./harness/cite";
import type { HarnessStepStatus } from "./harness/types";
import type {
  AiSystemLayers,
  AiChatRequest,
  AiJobError,
  AiJobNotice,
  AiMessage,
  AiModelParams,
  AiUsage,
  AiWebResult,
} from "./types";
import { normalizeWebResult, withWebSources } from "./web";

export const CHAT_RECORD_VERSION = 1;

/** One conversation (the record in the chats store). Messages are separate records keyed by `seq`. */
export interface AiChat {
  v: 1;
  /** ULID (also the value of the note key `ai-chat`). */
  id: string;
  title: string;
  titleByUser: boolean;
  /** Per chat; null = not chosen yet. */
  providerId: string | null;
  model: string | null;
  /** "Search my notes" for this chat (default off). */
  explore: boolean;
  /** Epoch ms: display and list order only. */
  created: number;
  updated: number;
  /** Highest message seq: the only message order key. */
  lastSeq: number;
  /** Set = the chat is in "Deleted chats". */
  trashedAt: number | null;
  /** Ids of the notes made by "Save as note". */
  savedNotes: string[];
  /** Sum of stored text lengths (size display, soft warning). */
  chars: number;
}

/** A note the user attached to a message: its body as it was when sent. */
export interface AiChatAttachment {
  kind: "note";
  noteId: string;
  title: string;
  text: string;
}

export interface AiChatCitation {
  noteId: string;
  quote: string | null;
  from: number;
  to: number;
  status: "verified" | "not-read" | "quote-not-found";
  title: string | null;
}

export type AiChatMessageState = "done" | "streaming" | "stopped" | "error";

export type AiChatNotice =
  { kind: "history-cut"; droppedMessages: number } | { kind: "interrupted" };

export interface AiChatStep {
  name: string;
  status: HarnessStepStatus;
}

export interface AiChatMessage {
  v: 1;
  chatId: string;
  seq: number;
  role: "user" | "assistant";
  text: string;
  /** User messages only. */
  attachments?: AiChatAttachment[];
  /** Assistant only: what answered. */
  providerId?: string;
  model?: string;
  /** Assistant: capped, shown collapsed, never inserted or saved. */
  thinking?: string;
  state: AiChatMessageState;
  /** Already passed through `redactSecrets`. */
  error?: AiJobError;
  notices?: (AiJobNotice | AiChatNotice)[];
  citations?: AiChatCitation[];
  /** Assistant: what the web searches of this answer found (only when web search was used for it). */
  web?: AiWebResult;
  steps?: AiChatStep[];
  usage?: AiUsage;
}

/** What the chat list and the panel window need to know about a chat. */
export interface AiChatSummary {
  id: string;
  title: string;
  providerId: string | null;
  model: string | null;
  explore: boolean;
  updated: number;
  trashedAt: number | null;
  chars: number;
  lastSeq: number;
}

export const CHAT_LIMITS = {
  maxInputChars: 200_000,
  maxAttachChars: 2_000_000,
  maxThinkingChars: 100_000,
  titleChars: 60,
  warnTotalChars: 50_000_000,
} as const;

export const CHAT_SYSTEM_PROMPT = [
  "You are a helpful assistant inside a notes app.",
  "Answer in the language the user writes in.",
  "The user's notes are not visible to you: their content appears only when the user attaches a note to a message (as <note> blocks) or, when you have note tools, when you read it with them.",
].join("\n");

/** The shorter base prompt for small local models. */
export const CHAT_SYSTEM_PROMPT_COMPACT = [
  "You are an assistant in a notes app. Answer in the user's language.",
  "You cannot see the user's notes unless they are attached as <note> blocks or you read them with tools.",
].join("\n");

export const CHAT_SUMMARY_PROMPT = [
  "Summarize the conversation below as a note for the user's notes app.",
  "Write the title on the first line as a Markdown heading (# Title), then the key points, decisions and open questions as short Markdown sections or lists.",
  "Keep every [[ID|...]] link exactly as written.",
  "Write in the language of the conversation. Do not add anything that was not said.",
].join("\n");

// ---------------------------------------------------------------------------------------------------------------
// Normalizing stored records

const isObj = (v: unknown): v is Record<string, unknown> =>
  typeof v === "object" && v !== null && !Array.isArray(v);
const str = (v: unknown, d = ""): string => (typeof v === "string" ? v : d);
const num = (v: unknown, d: number): number =>
  typeof v === "number" && Number.isFinite(v) ? v : d;

/** A chat record from storage; null when it is not one (the caller skips it and never deletes it). Unknown fields stay. */
export function normalizeChat(raw: unknown): AiChat | null {
  if (!isObj(raw) || raw.v !== 1 || typeof raw.id !== "string" || raw.id === "") return null;
  const lastSeq = Math.max(0, Math.floor(num(raw.lastSeq, 0)));
  return {
    ...raw,
    v: 1,
    id: raw.id,
    title: str(raw.title),
    titleByUser: raw.titleByUser === true,
    providerId: typeof raw.providerId === "string" ? raw.providerId : null,
    model: typeof raw.model === "string" ? raw.model : null,
    explore: raw.explore === true,
    created: num(raw.created, 0),
    updated: num(raw.updated, 0),
    lastSeq,
    trashedAt:
      typeof raw.trashedAt === "number" && Number.isFinite(raw.trashedAt) ? raw.trashedAt : null,
    savedNotes: Array.isArray(raw.savedNotes)
      ? raw.savedNotes.filter((x): x is string => typeof x === "string")
      : [],
    chars: Math.max(0, Math.floor(num(raw.chars, 0))),
  };
}

const STATES: readonly AiChatMessageState[] = ["done", "streaming", "stopped", "error"];

function normalizeNotices(v: unknown): AiChatMessage["notices"] {
  if (!Array.isArray(v)) return undefined;
  const out: NonNullable<AiChatMessage["notices"]> = [];
  for (const n of v) {
    if (!isObj(n)) continue;
    switch (n.kind) {
      case "length-cut":
      case "tools-off":
      case "interrupted":
        out.push({ kind: n.kind });
        break;
      case "history-cut":
        out.push({
          kind: "history-cut",
          droppedMessages: Math.max(0, Math.floor(num(n.droppedMessages, 0))),
        });
        break;
      case "input-cut":
        out.push({
          kind: "input-cut",
          sent: num(n.sent, 0),
          total: num(n.total, 0),
          canSplit: n.canSplit === true,
        });
        break;
      case "server-cut":
        out.push({
          kind: "server-cut",
          promptTokens: num(n.promptTokens, 0),
          contextLength: num(n.contextLength, 0),
        });
        break;
    }
  }
  return out;
}

function normalizeCitations(v: unknown): AiChatCitation[] | undefined {
  if (!Array.isArray(v)) return undefined;
  const out: AiChatCitation[] = [];
  for (const c of v) {
    if (!isObj(c) || typeof c.noteId !== "string") continue;
    const status =
      c.status === "verified" || c.status === "not-read" || c.status === "quote-not-found"
        ? c.status
        : "not-read";
    out.push({
      noteId: c.noteId,
      quote: typeof c.quote === "string" ? c.quote : null,
      from: Math.max(0, Math.floor(num(c.from, 0))),
      to: Math.max(0, Math.floor(num(c.to, 0))),
      status,
      title: typeof c.title === "string" ? c.title : null,
    });
  }
  return out;
}

function normalizeAttachments(v: unknown): AiChatAttachment[] | undefined {
  if (!Array.isArray(v)) return undefined;
  const out: AiChatAttachment[] = [];
  for (const a of v) {
    if (!isObj(a) || typeof a.noteId !== "string") continue;
    out.push({ kind: "note", noteId: a.noteId, title: str(a.title), text: str(a.text) });
  }
  return out;
}

/** A message record from storage; null when it is not one. Unknown fields stay. */
export function normalizeChatMessage(raw: unknown): AiChatMessage | null {
  if (!isObj(raw) || raw.v !== 1 || typeof raw.chatId !== "string" || raw.chatId === "")
    return null;
  if (typeof raw.seq !== "number" || !Number.isInteger(raw.seq) || raw.seq < 1) return null;
  if (raw.role !== "user" && raw.role !== "assistant") return null;
  if (typeof raw.text !== "string") return null;
  const state = STATES.includes(raw.state as AiChatMessageState)
    ? (raw.state as AiChatMessageState)
    : "done";
  const out: AiChatMessage = {
    ...raw,
    v: 1,
    chatId: raw.chatId,
    seq: raw.seq,
    role: raw.role,
    text: raw.text,
    state: raw.role === "user" ? "done" : state,
  };
  const attachments = normalizeAttachments(raw.attachments);
  if (attachments) out.attachments = attachments;
  else delete out.attachments;
  const notices = normalizeNotices(raw.notices);
  if (notices) out.notices = notices;
  else delete out.notices;
  const citations = normalizeCitations(raw.citations);
  if (citations) out.citations = citations;
  else delete out.citations;
  const web = normalizeWebResult(raw.web);
  if (web) out.web = web;
  else delete out.web;
  if (isObj(raw.error) && typeof raw.error.message === "string") {
    out.error = { ...(raw.error as unknown as AiJobError), kind: str(raw.error.kind, "unknown") };
  } else delete out.error;
  if (typeof raw.thinking !== "string") delete out.thinking;
  if (typeof raw.model !== "string") delete out.model;
  if (typeof raw.providerId !== "string") delete out.providerId;
  if (Array.isArray(raw.steps)) {
    out.steps = raw.steps
      .filter((s): s is Record<string, unknown> => isObj(s) && typeof s.name === "string")
      .map((s) => ({
        name: s.name as string,
        status:
          (["ok", "error", "repeated", "not-run"] as const).find((x) => x === s.status) ?? "ok",
      }));
  } else delete out.steps;
  return out;
}

// ---------------------------------------------------------------------------------------------------------------
// Titles

/** The chat title from the first message: its first non-empty line, whitespace collapsed, cut on a code point. */
export function chatTitleFrom(text: string): string {
  for (const line of text.split(/\r\n|\r|\n/)) {
    const t = line.replace(/\s+/gu, " ").trim();
    if (t === "") continue;
    const cps = Array.from(t);
    return cps.length > CHAT_LIMITS.titleChars
      ? `${cps.slice(0, CHAT_LIMITS.titleChars).join("").trimEnd()}…`
      : t;
  }
  return "";
}

/** Caps model scratch text: the head is kept, a marker ends it. */
export function capThinking(text: string): string {
  if (text.length <= CHAT_LIMITS.maxThinkingChars) return text;
  let cut = CHAT_LIMITS.maxThinkingChars;
  const c = text.charCodeAt(cut - 1);
  if (c >= 0xd800 && c <= 0xdbff) cut--; // do not split a surrogate pair
  return `${text.slice(0, cut)}…`;
}

// ---------------------------------------------------------------------------------------------------------------
// Building a request

/** The user message as sent: the text, then each attached note in a `<note>` block. */
export function chatUserContent(
  text: string,
  attachments: readonly Pick<AiChatAttachment, "noteId" | "title" | "text">[] | undefined,
): string {
  let out = text;
  for (const a of attachments ?? []) {
    out += `\n\n<note id="${a.noteId}" title="${a.title.replace(/["\r\n<>]/gu, " ")}">\n${a.text}\n</note>`;
  }
  return out;
}

export interface BuildChatInput {
  model: string;
  /** Default `CHAT_SYSTEM_PROMPT`. */
  system?: string;
  /** How `system` was put together, kept on the request for "what was sent". */
  layers?: AiSystemLayers;
  /** Earlier messages of the chat in seq order (the new one not included). */
  prior: readonly AiChatMessage[];
  text: string;
  attachments?: readonly AiChatAttachment[];
  /** Room for the variable text: computed with the system prompt as the fixed part. */
  room: InputRoom;
  params: AiModelParams;
  /** Share of the room history may take (default 1; 0.5 when the model also reads notes). */
  historyShare?: number;
}

export type BuildChatResult =
  | {
      ok: true;
      request: AiChatRequest;
      /** The new user message as sent. */
      userContent: string;
      /** Messages left out of the history to fit the room. */
      droppedMessages: number;
      /** The history as sent (plain turns, before the new message). */
      history: AiMessage[];
    }
  | { ok: false; reason: "too-long"; tokens: number; room: number | null };

interface Group {
  messages: AiMessage[];
}

/** User turns with their answers, `error`/empty answers left out; consecutive messages of one role are merged. */
function historyGroups(prior: readonly AiChatMessage[]): Group[] {
  const groups: Group[] = [];
  for (const m of prior) {
    if (m.role === "user") {
      groups.push({
        messages: [{ role: "user", content: chatUserContent(m.text, m.attachments) }],
      });
      continue;
    }
    if (m.state === "error" || m.state === "streaming" || m.text.trim() === "") continue;
    const last = groups[groups.length - 1];
    if (last === undefined) groups.push({ messages: [{ role: "assistant", content: m.text }] });
    else last.messages.push({ role: "assistant", content: m.text });
  }
  return groups;
}

const sizeOf = (messages: readonly AiMessage[], room: InputRoom): number =>
  room.chars !== null
    ? messages.reduce((n, m) => n + m.content.length, 0)
    : messages.reduce((n, m) => n + estimateTokens(m.content) + 8, 0);

/** Merges neighbours of the same role (a user message whose answer failed is followed by the next user message). */
function mergeRoles(messages: AiMessage[]): AiMessage[] {
  const out: AiMessage[] = [];
  for (const m of messages) {
    const last = out[out.length - 1];
    if (last?.role === m.role) {
      out[out.length - 1] = { role: m.role, content: `${last.content}\n\n${m.content}` };
    } else out.push({ ...m });
  }
  return out;
}

/**
 * The request for the next answer: system prompt, as much history as fits (whole user+answer pairs, newest first,
 * never the new message), then the new message with its attachments. Nothing else from the vault is ever added.
 */
export function buildChatRequest(input: BuildChatInput): BuildChatResult {
  const system = input.system ?? CHAT_SYSTEM_PROMPT;
  const userContent = chatUserContent(input.text, input.attachments);
  const { room } = input;
  const newSize = sizeOf([{ role: "user", content: userContent }], room);
  const limit = room.chars ?? room.tokens;
  if (limit !== null && newSize > limit) {
    return { ok: false, reason: "too-long", tokens: estimateTokens(userContent), room: limit };
  }
  const share = Math.min(1, Math.max(0, input.historyShare ?? 1));
  let budget = limit === null ? Infinity : Math.floor((limit - newSize) * share);
  const groups = historyGroups(input.prior);
  const kept: Group[] = [];
  let dropped = 0;
  let stop = false;
  for (let i = groups.length - 1; i >= 0; i--) {
    const g = groups[i]!;
    const size = sizeOf(g.messages, room);
    if (!stop && size <= budget) {
      kept.unshift(g);
      budget -= size;
    } else {
      stop = true; // never skip over a group to keep an older one
      dropped += g.messages.length;
    }
  }
  const history = mergeRoles(kept.flatMap((g) => g.messages));
  const messages = mergeRoles([...history, { role: "user", content: userContent }]);
  const request = applyModelParams(
    {
      model: input.model,
      system,
      messages,
      maxTokens: null,
      effort: null,
      stopSequences: [],
      ...(input.layers ? { layers: input.layers } : {}),
    },
    input.params,
  );
  return { ok: true, request, userContent, droppedMessages: dropped, history };
}

/** The request that continues a cut-off answer: history, the partial answer, then `continuePrompt`. */
export function buildContinueRequest(
  base: AiChatRequest,
  partial: string,
  continuePrompt: string,
): AiChatRequest {
  return {
    ...base,
    messages: [
      ...base.messages,
      { role: "assistant", content: partial },
      { role: "user", content: continuePrompt },
    ],
  };
}

// ---------------------------------------------------------------------------------------------------------------
// Quotes

const isCombining = (c: string): boolean => /[\p{M}ᅠ-ᇿힰ-퟿]/u.test(c);
const isSpace = (c: string): boolean => /\s/u.test(c);

/**
 * Where `quote` is in `body`, as UTF-16 offsets into `body`, comparing the way verification does (`normalizeQuote`:
 * NFC, curly quotes and dashes, whitespace runs, an ellipsis at either end). null when it is not there.
 */
export function findQuote(body: string, quote: string): { from: number; to: number } | null {
  const q = normalizeQuote(quote);
  if (q === "") return null;
  let norm = "";
  const starts: number[] = [];
  const ends: number[] = [];
  const push = (s: string, from: number, to: number): void => {
    norm += s;
    for (let k = s.length; k > 0; k--) {
      starts.push(from);
      ends.push(to);
    }
  };
  const plain = (s: string): string =>
    s.replace(/[‘’]/gu, "'").replace(/[“”]/gu, '"').replace(/[‐-—]/gu, "-");
  let i = 0;
  while (i < body.length) {
    const cp = body.codePointAt(i)!;
    const first = String.fromCodePoint(cp);
    if (isSpace(first)) {
      let j = i;
      while (j < body.length && isSpace(String.fromCodePoint(body.codePointAt(j)!))) {
        j += String.fromCodePoint(body.codePointAt(j)!).length;
      }
      push(" ", i, j);
      i = j;
      continue;
    }
    let j = i + first.length;
    while (j < body.length) {
      const next = String.fromCodePoint(body.codePointAt(j)!);
      if (!isCombining(next)) break;
      j += next.length;
    }
    push(plain(body.slice(i, j).normalize("NFC")), i, j);
    i = j;
  }
  const at = norm.indexOf(q);
  if (at < 0) return null;
  return { from: starts[at]!, to: ends[at + q.length - 1]! };
}

// ---------------------------------------------------------------------------------------------------------------
// Citations as links; transcript; summary

/**
 * The answer with its `[cite:...]` spans written as note links: a verified one becomes `[[ID|Title]]` (then the quote
 * in quotation marks), an unverified one `(unverified source)`. Text without recorded citations is returned as is.
 */
export function citationsToLinks(
  text: string,
  citations: readonly AiChatCitation[] | undefined,
): string {
  if (!citations || citations.length === 0) return text;
  const byFrom = new Map(citations.map((c) => [c.from, c]));
  let out = "";
  let at = 0;
  for (const p of parseCitations(text)) {
    const c = byFrom.get(p.from);
    if (c?.noteId !== p.noteId) continue;
    out += text.slice(at, p.from);
    at = p.to;
    if (c.status === "verified" && isUlid(c.noteId)) {
      out += formatNoteLink(c.noteId, { text: c.title });
      if (c.quote !== null) out += ` "${c.quote}"`;
    } else {
      if (out !== "" && !/\s$/u.test(out)) out += " ";
      out += "(unverified source)";
    }
  }
  return out + text.slice(at);
}

function transcriptEntry(m: AiChatMessage): string | null {
  if (m.state === "error" || m.state === "streaming") return null;
  if (m.role === "user") {
    let out = `**You**\n\n${m.text}`;
    for (const a of m.attachments ?? []) {
      out += isUlid(a.noteId)
        ? `\nAttached: ${formatNoteLink(a.noteId, { text: a.title })}`
        : `\nAttached: ${a.title}`;
    }
    return out;
  }
  const body = withWebSources(citationsToLinks(m.text, m.citations), m.web);
  return `**AI**${m.model ? ` · ${m.model}` : ""}\n\n${body}${m.state === "stopped" ? "\n\n(stopped)" : ""}`;
}

/**
 * The conversation as note text: fixed English labels, messages in seq order, no thinking, steps or notices. Verified
 * citations are note links; errors are left out.
 */
export function chatTranscript(messages: readonly AiChatMessage[]): string {
  return [...messages]
    .sort((a, b) => a.seq - b.seq)
    .map(transcriptEntry)
    .filter((s): s is string => s !== null)
    .join("\n\n");
}

/** The end of the transcript that fits `room`, whole messages only, for the summary request. */
export function summaryInput(
  messages: readonly AiChatMessage[],
  room: InputRoom,
): { text: string; kept: number; total: number; truncated: boolean } {
  const entries = [...messages]
    .sort((a, b) => a.seq - b.seq)
    .map(transcriptEntry)
    .filter((s): s is string => s !== null);
  const budgetOf = (s: string): number => (room.chars !== null ? s.length : estimateTokens(s) + 2);
  let left = room.chars ?? room.tokens ?? Infinity;
  const kept: string[] = [];
  let truncated = false;
  for (let i = entries.length - 1; i >= 0; i--) {
    const cost = budgetOf(entries[i]!);
    if (cost > left && kept.length > 0) break;
    if (cost > left) {
      // Even the newest message alone is too long: keep its start.
      const e = entries[i]!;
      const fit = room.chars !== null ? left : fitChars(e, left);
      kept.unshift(e.slice(0, Math.max(0, fit)));
      truncated = true;
      break;
    }
    left -= cost;
    kept.unshift(entries[i]!);
  }
  return { text: kept.join("\n\n"), kept: kept.length, total: entries.length, truncated };
}

/**
 * The summary request: the summary prompt as system text (`system` when the caller added the model's own
 * instructions to it), the transcript as the one user message.
 */
export function buildSummaryRequest(
  model: string,
  transcript: string,
  params: AiModelParams,
  system: string = CHAT_SUMMARY_PROMPT,
): AiChatRequest {
  return applyModelParams(
    {
      model,
      system,
      messages: [{ role: "user", content: transcript }],
      maxTokens: null,
      effort: null,
      stopSequences: [],
    },
    params,
  );
}

/** Splits the model's summary into the title (`# Title` on the first line) and the body. */
export function parseSummary(text: string): { title: string; body: string } {
  let t = text.replace(/\r\n?/g, "\n").trim();
  const fence = /^```(?:markdown|md)?\n([\s\S]*?)\n```$/u.exec(t);
  if (fence) t = fence[1]!.trim();
  const m = /^#[ \t]+(.+?)[ \t]*(?:\n+|$)/u.exec(t);
  if (!m) return { title: "", body: t };
  return { title: m[1]!.replace(/\s+#+\s*$/u, "").trim(), body: t.slice(m[0].length) };
}

// ---------------------------------------------------------------------------------------------------------------
// Insert into a note

/**
 * What to insert at body offset `at` so the text stands as its own block: a blank line before it unless `at` is at a
 * line start, a blank line after it when more text follows on that line. The note's own line ending is used.
 */
export function insertionText(body: string, at: number, text: string): string {
  const eol = body.includes("\r\n")
    ? "\r\n"
    : body.includes("\n")
      ? "\n"
      : body.includes("\r")
        ? "\r"
        : "\n";
  const block = text.replace(/\s+$/u, "").replace(/\r\n|\r|\n/g, eol);
  const prev = at > 0 ? body[at - 1] : undefined;
  const next = at < body.length ? body[at] : undefined;
  const lineStart = prev === undefined || prev === "\n" || prev === "\r";
  const lineEnd = next === undefined || next === "\n" || next === "\r";
  return `${lineStart ? "" : eol + eol}${block}${lineEnd ? "" : eol + eol}`;
}
