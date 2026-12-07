// The chat part of the AI panel window protocol (pure, unit-tested). The main window owns the chats; the panel window
// shows a copy of the view state and sends the user's clicks as `ChatCall`s. A state update is a whole snapshot with a
// number that only grows, so an update that arrives late is dropped and a missed one can never leave a half-applied
// copy. Calls that need an answer (send, insert, save) carry an id and get a `chat-reply`.
import { normalizeChatMessage, type AiChatSummary } from "@postapad/core";
import type {
  ChatMessageView,
  ChatOpenView,
  ChatSummaryView,
  ChatTargetOption,
  ChatViewState,
  InsertResult,
  SendResult,
} from "./types";

export type ChatCall =
  | { call: "start" | "new-chat" | "empty-trash" | "summary-stop" | "summary-close" }
  | { call: "view"; chatId: string | null }
  | { call: "send"; chatId: string; text: string; web?: boolean }
  | { call: "stop" | "attach" | "trash" | "restore" | "purge" | "summary-start"; chatId: string }
  | { call: "retry" | "continue" | "insert" | "sent"; chatId: string; seq: number }
  | { call: "unattach"; chatId: string; noteId: string }
  | { call: "target"; chatId: string; providerId: string; model: string }
  | { call: "explore"; chatId: string; on: boolean }
  | { call: "rename"; chatId: string; title: string }
  | { call: "cite"; noteId: string; quote: string | null }
  | { call: "models"; providerId: string }
  | { call: "model-settings"; providerId: string; model: string | null }
  | { call: "save"; chatId: string; title: string; body: string };

export type ChatReply =
  | { kind: "send"; result: SendResult }
  | { kind: "insert"; result: InsertResult }
  | { kind: "sent"; text: string | null }
  | { kind: "save"; noteId: string | null };

const MAX_SHORT = 4_000;
const MAX_TEXT = 4_000_000;

const isStr = (v: unknown, max = MAX_SHORT): v is string =>
  typeof v === "string" && v.length <= max;
const isObj = (v: unknown): v is Record<string, unknown> =>
  typeof v === "object" && v !== null && !Array.isArray(v);
const isInt = (v: unknown): v is number => typeof v === "number" && Number.isSafeInteger(v);
const isNum = (v: unknown): v is number => typeof v === "number" && Number.isFinite(v);

const PLAIN = ["start", "new-chat", "empty-trash", "summary-stop", "summary-close"] as const;
const BY_CHAT = ["stop", "attach", "trash", "restore", "purge", "summary-start"] as const;
const BY_SEQ = ["retry", "continue", "insert", "sent"] as const;
const has = (list: readonly string[], v: unknown): boolean =>
  typeof v === "string" && list.includes(v);

/** A call from the panel window, or null when anything in it is not valid. */
export function parseChatCall(v: unknown): ChatCall | null {
  if (!isObj(v)) return null;
  const c = v.call;
  if (has(PLAIN, c)) return { call: c as (typeof PLAIN)[number] };
  if (c === "view")
    return v.chatId === null || isStr(v.chatId) ? { call: "view", chatId: v.chatId } : null;
  if (c === "send")
    return isStr(v.chatId) && isStr(v.text, 400_000)
      ? { call: "send", chatId: v.chatId, text: v.text, ...(v.web === true ? { web: true } : {}) }
      : null;
  if (has(BY_CHAT, c)) return isStr(v.chatId) ? { call: c as "stop", chatId: v.chatId } : null;
  if (has(BY_SEQ, c))
    return isStr(v.chatId) && isInt(v.seq)
      ? { call: c as "retry", chatId: v.chatId, seq: v.seq }
      : null;
  if (c === "unattach")
    return isStr(v.chatId) && isStr(v.noteId)
      ? { call: "unattach", chatId: v.chatId, noteId: v.noteId }
      : null;
  if (c === "target")
    return isStr(v.chatId) && isStr(v.providerId) && isStr(v.model)
      ? { call: "target", chatId: v.chatId, providerId: v.providerId, model: v.model }
      : null;
  if (c === "explore")
    return isStr(v.chatId) && typeof v.on === "boolean"
      ? { call: "explore", chatId: v.chatId, on: v.on }
      : null;
  if (c === "rename")
    return isStr(v.chatId) && isStr(v.title)
      ? { call: "rename", chatId: v.chatId, title: v.title }
      : null;
  if (c === "cite")
    return isStr(v.noteId) && (v.quote === null || isStr(v.quote))
      ? { call: "cite", noteId: v.noteId, quote: v.quote }
      : null;
  if (c === "models")
    return isStr(v.providerId) ? { call: "models", providerId: v.providerId } : null;
  if (c === "model-settings")
    return isStr(v.providerId) && (v.model === null || isStr(v.model))
      ? { call: "model-settings", providerId: v.providerId, model: v.model }
      : null;
  if (c === "save")
    return isStr(v.chatId) && isStr(v.title) && isStr(v.body, MAX_TEXT)
      ? { call: "save", chatId: v.chatId, title: v.title, body: v.body }
      : null;
  return null;
}

const SEND_REASONS = [
  "busy",
  "sending",
  "no-target",
  "empty",
  "input-too-long",
  "attach-too-long",
  "too-long",
  "unavailable",
  "failed",
];

export function parseChatReply(v: unknown): ChatReply | null {
  if (!isObj(v)) return null;
  if (v.kind === "send" && isObj(v.result)) {
    const r = v.result;
    if (r.ok === true) return { kind: "send", result: { ok: true } };
    if (r.ok === false && has(SEND_REASONS, r.reason)) {
      return {
        kind: "send",
        result: {
          ok: false,
          reason: r.reason as never,
          ...(isNum(r.tokens) ? { tokens: r.tokens } : {}),
          ...(r.room === null || isNum(r.room) ? { room: r.room } : {}),
        },
      };
    }
    return null;
  }
  if (v.kind === "insert" && (v.result === "ok" || v.result === "no-note" || v.result === "failed"))
    return { kind: "insert", result: v.result };
  if (v.kind === "sent" && (v.text === null || isStr(v.text, MAX_TEXT)))
    return { kind: "sent", text: v.text };
  if (v.kind === "save" && (v.noteId === null || isStr(v.noteId)))
    return { kind: "save", noteId: v.noteId };
  return null;
}

function parseSummaryRow(v: unknown): AiChatSummary | null {
  if (!isObj(v) || !isStr(v.id) || !isStr(v.title)) return null;
  if (!(v.providerId === null || isStr(v.providerId))) return null;
  if (!(v.model === null || isStr(v.model))) return null;
  if (typeof v.explore !== "boolean" || !isNum(v.updated) || !isNum(v.chars) || !isInt(v.lastSeq))
    return null;
  if (!(v.trashedAt === null || isNum(v.trashedAt))) return null;
  return {
    id: v.id,
    title: v.title,
    providerId: v.providerId,
    model: v.model,
    explore: v.explore,
    updated: v.updated,
    trashedAt: v.trashedAt,
    chars: v.chars,
    lastSeq: v.lastSeq,
  };
}

function rows(v: unknown): AiChatSummary[] | null {
  if (!Array.isArray(v)) return null;
  const out: AiChatSummary[] = [];
  for (const r of v) {
    const row = parseSummaryRow(r);
    if (!row) return null;
    out.push(row);
  }
  return out;
}

function parseOpen(v: unknown): ChatOpenView | null | undefined {
  if (v === null) return null;
  if (!isObj(v)) return undefined;
  const chat = parseSummaryRow(v.chat);
  if (!chat || !Array.isArray(v.messages) || !Array.isArray(v.attachments)) return undefined;
  if (typeof v.answering !== "boolean") return undefined;
  const messages: ChatMessageView[] = [];
  for (const m of v.messages) {
    const n = normalizeChatMessage(m);
    if (!n || n.text.length > MAX_TEXT) return undefined;
    const sent = isObj(m) && typeof m.sent === "string" ? m.sent : undefined;
    if (sent !== undefined && sent.length > MAX_TEXT) return undefined;
    const hasSent = isObj(m) && m.hasSent === true;
    messages.push({
      ...n,
      ...(sent !== undefined ? { sent } : {}),
      ...(hasSent ? { hasSent } : {}),
    });
  }
  const attachments: ChatOpenView["attachments"] = [];
  for (const a of v.attachments) {
    if (!isObj(a) || !isStr(a.noteId) || !isStr(a.title)) return undefined;
    attachments.push({ noteId: a.noteId, title: a.title });
  }
  return { chat, messages, attachments, answering: v.answering };
}

function parseSummaryView(v: unknown): ChatSummaryView | null | undefined {
  if (v === null) return null;
  if (!isObj(v) || !isStr(v.chatId)) return undefined;
  if (!has(["running", "done", "error", "stopped"], v.state)) return undefined;
  if (!isStr(v.text, MAX_TEXT) || !isStr(v.thinking, MAX_TEXT)) return undefined;
  if (!(v.error === null || isStr(v.error))) return undefined;
  if (!(v.sent === null || isStr(v.sent, MAX_TEXT))) return undefined;
  const cut =
    isObj(v.cut) && isInt(v.cut.kept) && isInt(v.cut.total)
      ? {
          kept: v.cut.kept,
          total: v.cut.total,
          ...(v.cut.partial === true ? { partial: true } : {}),
        }
      : null;
  return {
    chatId: v.chatId,
    state: v.state as ChatSummaryView["state"],
    text: v.text,
    thinking: v.thinking,
    error: v.error,
    cut,
    sent: v.sent,
  };
}

/**
 * What the panel window needs of the view state: no attachment text (titles and ids only) and no "What was sent"
 * (marked `hasSent`, fetched on demand), so a streamed token does not post megabytes.
 */
export function toWireState(state: ChatViewState): ChatViewState {
  if (!state.open) return state;
  return {
    ...state,
    open: {
      ...state.open,
      messages: state.open.messages.map((m): ChatMessageView => {
        const { sent, ...rest } = m;
        return {
          ...rest,
          ...(m.attachments ? { attachments: m.attachments.map((a) => ({ ...a, text: "" })) } : {}),
          ...(sent !== undefined ? { hasSent: true } : {}),
        };
      }),
    },
  };
}

/** A chat view state from the main window, or null when anything in it is not valid. */
export function parseChatState(v: unknown): ChatViewState | null {
  if (!isObj(v) || typeof v.ready !== "boolean") return null;
  const list = rows(v.list);
  const trashed = rows(v.trashed);
  const open = parseOpen(v.open);
  const summary = parseSummaryView(v.summary);
  if (!list || !trashed || open === undefined || summary === undefined) return null;
  if (!Array.isArray(v.targets)) return null;
  const targets: ChatTargetOption[] = [];
  for (const t of v.targets) {
    if (!isObj(t) || !isStr(t.providerId) || !isStr(t.name) || typeof t.exploreOk !== "boolean")
      return null;
    if (!Array.isArray(t.models) || !t.models.every((m) => isStr(m))) return null;
    targets.push({
      providerId: t.providerId,
      name: t.name,
      models: t.models,
      exploreOk: t.exploreOk,
      webMode: t.webMode === "native" || t.webMode === "endpoint" ? t.webMode : null,
    });
  }
  if (typeof v.exploreOn !== "boolean" || typeof v.canInsert !== "boolean") return null;
  if (!isNum(v.totalChars) || typeof v.large !== "boolean") return null;
  return {
    ready: v.ready,
    list,
    trashed,
    open,
    targets,
    exploreOn: v.exploreOn,
    webOn: v.webOn === true,
    canInsert: v.canInsert,
    summary,
    totalChars: v.totalChars,
    large: v.large,
  };
}

/** The window's copy of the chat state and the number of the update it holds. */
export interface ChatsCopy {
  rev: number | null;
  state: ChatViewState | null;
}

export const emptyChatsCopy = (): ChatsCopy => ({ rev: null, state: null });

/** The copy after an update; an update older than the copy is dropped (`null`: nothing changes). */
export function applyChatsUpdate(
  copy: ChatsCopy,
  u: { rev: number; full: boolean; state: ChatViewState },
): ChatsCopy | null {
  if (!u.full && copy.rev !== null && u.rev <= copy.rev) return null;
  return { rev: u.rev, state: u.state };
}
