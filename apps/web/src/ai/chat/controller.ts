// The chat controller: the one owner of chat state in the main window. It builds requests, runs them through the AI
// runtime, persists at fixed points (user message before the request, the answer at its start and at its end) and
// exposes a view state plus the actions the UI calls. Order is explicit: awaits, one writer (the store), one run per
// chat behind a lock; nothing is ordered by a timer. Nothing reaches a note without the user's accept:
// "Insert" only proposes a suggestion, "Save" writes only after the dialog's Save.
import {
  AiError,
  CHAT_LIMITS,
  CHAT_SUMMARY_PROMPT,
  buildChatRequest,
  buildContinueRequest,
  buildSummaryRequest,
  capThinking,
  chatSystemPrompt,
  composeSystem,
  citationsToLinks,
  fallbackInputChars,
  harnessAllowed,
  harnessSupportsKind,
  inputRoom,
  isAiError,
  modelParamsFor,
  providerForTask,
  providerUsable,
  redactSecrets,
  resolveHarnessProfile,
  resolveWebMode,
  withWebSources,
  type WebMode,
  summaryInput,
  textEditDraft,
  type AiChat,
  type AiChatCitation,
  type AiChatMessage,
  type AiChatNotice,
  type AiChatRequest,
  type AiChatSummary,
  type AiJobError,
  type AiJobNotice,
  type AiPlatform,
  type AiSettings,
  type AiMessage,
  insertionText,
  noteBody,
} from "@postapad/core";
import type { AiRunResult, AiRuntime } from "../runtime";
import type { ChatBackend } from "./backend";
import { createChatStore, type ChatStore, type RunLocks } from "./store";
import {
  emptyChatState,
  type ChatActions,
  type ChatMessageView,
  type ChatSummaryView,
  type ChatTargetOption,
  type ChatViewState,
  type InsertResult,
  type SendResult,
} from "./types";
import { t } from "../../i18n";

/** A note attached to a message, as read when it is sent. */
interface AiAttachmentLike {
  noteId: string;
  title: string;
  text: string;
}

/** What the controller needs from the rest of the app (a fake in tests). */
export interface ChatEnv {
  settings(): AiSettings;
  platform(): AiPlatform;
  agyEnabled(): boolean;
  runtime(): AiRuntime | null;
  /** The model's context length as the server reports it, or null. */
  contextFor(providerId: string, model: string): Promise<number | null>;
  /** The note open in the main editor and whether it can be edited, or null. */
  currentNote(): { id: string; title: string; editable: boolean } | null;
  /** The note's body (after the frontmatter) as it is now, the open editor's text first; null when it does not exist. */
  readBody(noteId: string): Promise<{ title: string; body: string } | null>;
  /** Where "Insert" goes: the open note's text and the caret as an offset into that text. */
  insertPoint(): Promise<{ noteId: string; text: string; caret: number } | null>;
  /** Writes a new note linked to the chat and opens it; resolves with its id. */
  saveNote(title: string, body: string, chatId: string): Promise<string>;
  /** Opens a note and selects the quote when it is found (a view of the note, nothing is written). */
  openCite(noteId: string, quote: string | null): Promise<void>;
  openModelSettings(providerId: string, model: string | null): void;
  say(text: string): void;
  /** Texts the controller needs (translated by the app). */
  text(key: "insertProposed" | "noNote"): string;
}

export interface ChatControllerOptions {
  env: ChatEnv;
  openBackend: () => Promise<ChatBackend>;
  lockName: (chatId: string) => string;
  locks?: RunLocks;
  announce?: (chatId: string | null) => void;
  newId: () => string;
  continuePrompt: string;
}

export interface ChatController extends ChatActions {
  /** Opens the database and reads the chats (once). */
  start(): Promise<void>;
  getState(): ChatViewState;
  subscribe(fn: () => void): () => void;
  /** Tells this window another tab changed a chat. */
  refresh(chatId: string | null): void;
  /** The chat whose record or messages were last asked for (the one shown). */
  openId(): string | null;
  store(): ChatStore | null;
  /** Aborts every run and closes the database (AI turned off). */
  dispose(): void;
  /** Re-reads the editor-dependent parts of the state (the open note changed). */
  touch(): void;
}

const failure = (e: unknown): AiJobError => {
  if (isAiError(e)) {
    return {
      kind: e.kind,
      message: redactSecrets(e.message, []),
      ...(e.wait ? { wait: e.wait } : {}),
      ...(e.tokens ? { tokens: e.tokens } : {}),
    };
  }
  return { kind: "bad-response", message: "The answer could not be completed." };
};

const summaryOf = (c: AiChat): AiChatSummary => ({
  id: c.id,
  title: c.title,
  providerId: c.providerId,
  model: c.model,
  explore: c.explore,
  updated: c.updated,
  trashedAt: c.trashedAt,
  chars: c.chars,
  lastSeq: c.lastSeq,
});

const citationsOf = (res: AiRunResult): AiChatCitation[] | undefined =>
  res.citations?.map((c) => ({
    noteId: c.noteId,
    quote: c.quote,
    from: c.from,
    to: c.to,
    status: c.status,
    title: c.title,
  }));

export function createChatController(opts: ChatControllerOptions): ChatController {
  const { env } = opts;
  let store: ChatStore | null = null;
  let starting: Promise<void> | null = null;
  let openChat: string | null = null;
  let disposed = false;
  const isDisposed = (): boolean => disposed;
  const subs = new Set<() => void>();
  const controllers = new Map<string, AbortController>();
  const attachments = new Map<string, { noteId: string; title: string }[]>();
  const sent = new Map<string, string>();
  const models = new Map<string, string[]>();
  let summary: (ChatSummaryView & { ctrl: AbortController | null }) | null = null;
  const emit = (): void => subs.forEach((fn) => fn());

  /** Changes to a chat made by buttons run one after another; a send waits for them (explicit order). */
  let ops: Promise<unknown> = Promise.resolve();
  const queued = (fn: () => Promise<unknown>): Promise<unknown> => {
    ops = ops.then(fn).catch(() => env.say("Something went wrong with the chat."));
    return ops;
  };

  const keyOf = (chatId: string, seq: number): string => `${chatId}:${seq}`;

  // ---- request building ----

  interface Prepared {
    request: AiChatRequest;
    userContent: string;
    history: AiMessage[];
    dropped: number;
    explore: boolean;
    /** The chat wanted to explore, but the model's settings turn tools off. */
    toolsOff: boolean;
    /** The chat's task and rules without the model's own instructions (the harness adds its rules before them). */
    baseSystem: string;
    /** This message may search the web: the way it does. */
    web: WebMode | null;
  }

  async function prepare(
    chat: AiChat,
    prior: readonly AiChatMessage[],
    text: string,
    atts: readonly AiAttachmentLike[],
    useWeb = false,
  ): Promise<Prepared | { tooLong: { tokens: number; room: number | null } } | "no-target"> {
    const ai = env.settings();
    const provider = ai.providers.find((p) => p.id === chat.providerId);
    if (
      !provider ||
      chat.model === null ||
      !providerUsable(provider, env.platform(), env.agyEnabled())
    )
      return "no-target";
    if (provider.kind === "agy-cli") return "no-target";
    const params = modelParamsFor(ai, provider.id, chat.model);
    const context = await env.contextFor(provider.id, chat.model);
    const h = resolveHarnessProfile(ai, provider, chat.model, context);
    const composed = composeSystem(chatSystemPrompt(h.style), "", h.instructions, h.style);
    const room = inputRoom(
      provider.kind,
      params,
      context,
      composed.system,
      fallbackInputChars(provider),
    );
    const explore = chat.explore && harnessAllowed(ai, { explore: true }, { config: provider }, h);
    const toolsOff =
      chat.explore &&
      h.tools === "off" &&
      harnessAllowed(ai, { explore: true }, { config: provider });
    const built = buildChatRequest({
      system: composed.system,
      layers: composed.layers,
      model: chat.model,
      prior,
      text,
      attachments: atts.map((a) => ({ kind: "note" as const, ...a })),
      room,
      params,
      ...(explore ? { historyShare: 0.5 } : {}),
    });
    if (!built.ok) return { tooLong: { tokens: built.tokens, room: built.room } };
    const web = useWeb ? resolveWebMode(ai, provider.kind, env.platform(), env.agyEnabled()) : null;
    return {
      request:
        web === "native"
          ? { ...built.request, webSearch: { maxUses: ai.web.maxSearches } }
          : built.request,
      userContent: built.userContent,
      history: built.history,
      dropped: built.droppedMessages,
      explore,
      toolsOff,
      baseSystem: composed.base,
      web,
    };
  }

  // ---- running one answer ----

  /** The abort handle of a chat's run, made when the run lock is taken. */
  function startCtrl(chatId: string): AbortController {
    const ctrl = new AbortController();
    controllers.set(chatId, ctrl);
    emit();
    return ctrl;
  }

  /** Streams the answer of `prep` into the answer message at `ans.seq`, then writes the end state. */
  async function runAnswer(
    s: ChatStore,
    chat: AiChat,
    ansSeq: number,
    prep: Prepared,
    preseen: AiAttachmentLike[],
    cont: { base: string; request: AiChatRequest } | null,
    ctrl: AbortController,
  ): Promise<void> {
    const rt = env.runtime();
    const isAborted = (): boolean => ctrl.signal.aborted;
    let text = cont?.base ?? "";
    let thinking = "";
    const request = cont ? cont.request : prep.request;
    sent.set(keyOf(chat.id, ansSeq), JSON.stringify(request, null, 2));
    const notices: (AiJobNotice | AiChatNotice)[] = [];
    if (prep.toolsOff && !cont) notices.push({ kind: "tools-off" });
    if (prep.dropped > 0 && !cont)
      notices.push({ kind: "history-cut", droppedMessages: prep.dropped });
    try {
      if (!rt) throw new AiError("config", t("ai.error.unavailable", "AI is not available."));
      if (isAborted()) throw new AiError("aborted", "Stopped."); // Stop came before the request
      if (cont) s.patchLive(chat.id, ansSeq, { state: "streaming" });
      const res = await rt.run(
        {
          providerId: chat.providerId ?? "",
          model: chat.model ?? "",
          request,
          ...(prep.web ? { web: prep.web } : {}),
          ...((prep.explore || prep.web === "endpoint") && !cont
            ? {
                harness: {
                  instructions: prep.baseSystem,
                  question: prep.userContent,
                  history: prep.history,
                  preseen: preseen.map((a) => ({ id: a.noteId, title: a.title, text: a.text })),
                },
              }
            : {}),
        },
        ctrl.signal,
        (e) => {
          if (e.type === "text") {
            text += e.text;
            s.patchLive(chat.id, ansSeq, { text });
          } else if (e.type === "thinking") {
            thinking = capThinking(thinking + e.text);
            s.patchLive(chat.id, ansSeq, { thinking });
          }
        },
      );
      if (isAborted()) throw new AiError("aborted", "Stopped.");
      if (res.inputCut) notices.push({ kind: "server-cut", ...res.inputCut });
      if (res.stop === "max-tokens") notices.push({ kind: "length-cut" });
      const finalText = cont ? cont.base + res.text : res.text;
      const think = capThinking(res.thinking !== "" ? res.thinking : thinking);
      const citations = citationsOf(res);
      await s.commit(chat.id, ansSeq, {
        text: finalText,
        state: "done",
        ...(think !== "" ? { thinking: think } : {}),
        notices,
        ...(citations && citations.length > 0 ? { citations } : {}),
        ...(res.steps && res.steps.length > 0 ? { steps: res.steps } : {}),
        ...(res.web &&
        (res.web.sources.length > 0 || res.web.queries.length > 0 || res.web.errors.length > 0)
          ? { web: res.web }
          : {}),
        ...(res.usage ? { usage: res.usage } : {}),
      });
    } catch (e) {
      const stopped = ctrl.signal.aborted || (isAiError(e) && e.kind === "aborted");
      const patch: Partial<AiChatMessage> = {
        text,
        ...(thinking !== "" ? { thinking } : {}),
        notices,
        state: stopped ? "stopped" : "error",
        ...(stopped ? {} : { error: failure(e) }),
      };
      try {
        await s.commit(chat.id, ansSeq, patch);
      } catch {
        env.say("The answer could not be saved.");
      }
    } finally {
      controllers.delete(chat.id);
      emit();
    }
  }

  // ---- state ----

  function targets(): ChatTargetOption[] {
    const ai = env.settings();
    return ai.providers
      .filter((p) => p.kind !== "agy-cli" && providerUsable(p, env.platform(), env.agyEnabled()))
      .map((p) => ({
        providerId: p.id,
        name: p.name,
        models: [...new Set([...(models.get(p.id) ?? []), ...(p.model ? [p.model] : [])])],
        exploreOk: harnessSupportsKind(p.kind),
        webMode: resolveWebMode(env.settings(), p.kind, env.platform(), env.agyEnabled()),
      }));
  }

  function getState(): ChatViewState {
    const s = store;
    if (!s) return emptyChatState();
    const chat = openChat === null ? null : s.getChat(openChat);
    const cur = env.currentNote();
    const open = chat
      ? {
          chat: summaryOf(chat),
          messages: s.messages(chat.id).map((m): ChatMessageView => {
            const k = keyOf(chat.id, m.seq);
            const snd = m.state === "streaming" ? undefined : sent.get(k);
            return snd === undefined ? m : { ...m, sent: snd };
          }),
          attachments: attachments.get(chat.id) ?? [],
          answering: s.isRunning(chat.id),
        }
      : null;
    return {
      ready: true,
      list: s.chats().map(summaryOf),
      trashed: s.trashed().map(summaryOf),
      open,
      targets: targets(),
      exploreOn: env.settings().explore,
      webOn: env.settings().web.enabled,
      canInsert: cur?.editable === true,
      summary: summary ? withoutCtrl(summary) : null,
      totalChars: s.totalChars(),
      large: s.totalChars() > CHAT_LIMITS.warnTotalChars,
    };
  }

  const withoutCtrl = (v: ChatSummaryView & { ctrl: AbortController | null }): ChatSummaryView => ({
    chatId: v.chatId,
    state: v.state,
    text: v.text,
    thinking: v.thinking,
    error: v.error,
    cut: v.cut,
    sent: v.sent,
  });

  // ---- actions ----

  async function ensureStore(): Promise<ChatStore> {
    await ctl.start();
    if (!store) throw new Error("The chats are not available.");
    return store;
  }

  async function newChat(): Promise<void> {
    const s = await ensureStore();
    const ai = env.settings();
    // An empty chat is reused instead of piling up empty ones.
    const empty = s.chats().find((c) => c.lastSeq === 0);
    const skill = "chat";
    const pref = Object.hasOwn(ai.tasks, skill) ? ai.tasks[skill] : undefined;
    const pid = providerForTask(ai, skill);
    const provider = pid === "ask" ? undefined : ai.providers.find((p) => p.id === pid);
    const usable =
      provider !== undefined &&
      provider.kind !== "agy-cli" &&
      providerUsable(provider, env.platform(), env.agyEnabled());
    const providerId = usable ? provider.id : null;
    const model = usable ? (pref?.model ?? provider.model ?? null) : null;
    if (empty) {
      await s.update(empty.id, { providerId, model, explore: false });
      openChat = empty.id;
    } else {
      openChat = (await s.create({ providerId, model, explore: false })).id;
    }
    await s.loadMessages(openChat);
    emit();
  }

  async function view(chatId: string | null): Promise<void> {
    const s = await ensureStore();
    openChat = chatId !== null && s.getChat(chatId) ? chatId : null;
    if (openChat !== null) await s.loadMessages(openChat);
    emit();
  }

  const lastTwo = (
    s: ChatStore,
    chatId: string,
    seq: number,
  ): { user: AiChatMessage; ans: AiChatMessage; prior: AiChatMessage[] } | null => {
    const all = s.messages(chatId);
    const ans = all.find((m) => m.seq === seq);
    const user = all.find((m) => m.seq === seq - 1);
    if (ans?.role !== "assistant" || user?.role !== "user") return null;
    if (all[all.length - 1]?.seq !== seq) return null;
    return { user, ans, prior: all.filter((m) => m.seq < user.seq) };
  };

  async function attachBodies(
    chatId: string,
  ): Promise<AiAttachmentLike[] | "attach-too-long" | "gone"> {
    const out: AiAttachmentLike[] = [];
    let total = 0;
    for (const a of attachments.get(chatId) ?? []) {
      const r = await env.readBody(a.noteId);
      if (!r) return "gone";
      total += r.body.length;
      if (r.body.length > CHAT_LIMITS.maxAttachChars || total > CHAT_LIMITS.maxAttachChars)
        return "attach-too-long";
      out.push({ noteId: a.noteId, title: r.title, text: r.body });
    }
    return out;
  }

  /** Chats whose message is being prepared (attachments, history, model facts) in this window. */
  const sending = new Set<string>();
  async function send(chatId: string, raw: string, web = false): Promise<SendResult> {
    if (sending.has(chatId)) return { ok: false, reason: "sending" };
    sending.add(chatId);
    try {
      return await sendNow(chatId, raw, web);
    } finally {
      sending.delete(chatId);
    }
  }

  async function sendNow(chatId: string, raw: string, web: boolean): Promise<SendResult> {
    await ops;
    const s = store;
    const chat = s?.getChat(chatId);
    if (!s || !chat || !env.runtime()) return { ok: false, reason: "unavailable" };
    if (raw.trim() === "") return { ok: false, reason: "empty" };
    if (raw.length > CHAT_LIMITS.maxInputChars) return { ok: false, reason: "input-too-long" };
    if (s.isRunning(chatId)) return { ok: false, reason: "busy" };
    const atts = await attachBodies(chatId);
    if (atts === "attach-too-long") return { ok: false, reason: "attach-too-long" };
    if (atts === "gone") return { ok: false, reason: "failed" };
    const prior = await s.loadMessages(chatId);
    const prep = await prepare(chat, prior, raw, atts, web);
    if (prep === "no-target") return { ok: false, reason: "no-target" };
    if ("tooLong" in prep) return { ok: false, reason: "too-long", ...prep.tooLong };
    return await new Promise<SendResult>((resolve) => {
      void s
        .withRunLock(chatId, async () => {
          // Stop works from the moment the chat is locked, even before the request exists.
          const ctrl = startCtrl(chatId);
          let ansSeq: number;
          try {
            // The user's message is written before anything is sent: nothing typed is lost on a disconnect.
            await s.appendUser(
              chatId,
              raw,
              atts.map((a) => ({ kind: "note" as const, ...a })),
            );
            attachments.delete(chatId);
            const ans = await s.beginAnswer(chatId, {
              providerId: chat.providerId ?? "",
              model: chat.model ?? "",
            });
            ansSeq = ans.seq;
          } catch {
            controllers.delete(chatId);
            emit();
            resolve({ ok: false, reason: "failed" });
            return;
          }
          resolve({ ok: true });
          await runAnswer(s, chat, ansSeq, prep, atts, null, ctrl);
        })
        .then((r) => {
          if (r.busy) resolve({ ok: false, reason: "busy" });
        })
        .catch(() => resolve({ ok: false, reason: "failed" }));
    });
  }

  async function retry(chatId: string, seq: number): Promise<void> {
    const s = store;
    const chat = s?.getChat(chatId);
    if (!s || !chat || !env.runtime()) return;
    const two = lastTwo(s, chatId, seq);
    if (two?.ans.state !== "error" || s.isRunning(chatId)) return; // only a failed answer is retried
    const atts = (two.user.attachments ?? []).map((a) => ({ ...a }));
    const prep = await prepare(chat, two.prior, two.user.text, atts);
    if (prep === "no-target" || "tooLong" in prep) {
      env.say("The message could not be sent again.");
      return;
    }
    await s.withRunLock(chatId, async () => {
      const ctrl = startCtrl(chatId);
      try {
        await s.beginAnswer(
          chatId,
          { providerId: chat.providerId ?? "", model: chat.model ?? "" },
          seq,
        );
      } catch (e) {
        controllers.delete(chatId);
        emit();
        throw e;
      }
      await runAnswer(s, chat, seq, prep, atts, null, ctrl);
    });
  }

  async function continueAnswer(chatId: string, seq: number): Promise<void> {
    const s = store;
    const chat = s?.getChat(chatId);
    if (!s || !chat || !env.runtime()) return;
    const two = lastTwo(s, chatId, seq);
    if (!two || two.ans.steps || s.isRunning(chatId)) return;
    if (two.ans.state !== "done" || !two.ans.notices?.some((n) => n.kind === "length-cut")) return;
    const atts = (two.user.attachments ?? []).map((a) => ({ ...a }));
    const prep = await prepare(chat, two.prior, two.user.text, atts);
    if (prep === "no-target" || "tooLong" in prep) return;
    const base = two.ans.text;
    const request = buildContinueRequest(prep.request, base, opts.continuePrompt);
    await s.withRunLock(chatId, async () => {
      await runAnswer(s, chat, seq, prep, atts, { base, request }, startCtrl(chatId));
    });
  }

  async function insert(chatId: string, seq: number): Promise<InsertResult> {
    const s = store;
    const rt = env.runtime();
    const msg = s?.messages(chatId).find((m) => m.seq === seq);
    if (!s || !rt || msg?.role !== "assistant" || msg.state === "streaming") return "failed";
    const at = await env.insertPoint();
    if (!at) {
      env.say(env.text("noNote"));
      return "no-note";
    }
    const body = noteBody(at.text);
    const start = at.text.length - body.length;
    const caret = Math.min(body.length, Math.max(0, at.caret - start));
    const ins = insertionText(
      body,
      caret,
      withWebSources(citationsToLinks(msg.text, msg.citations), msg.web),
    );
    try {
      rt.jobs.propose({
        skillId: "chat-insert",
        providerId: msg.providerId ?? "",
        model: msg.model ?? "",
        noteId: at.noteId,
        draft: textEditDraft(at.text, at.noteId, [{ from: caret, to: caret, insert: ins }]),
      });
    } catch {
      return "failed";
    }
    env.say(env.text("insertProposed"));
    return "ok";
  }

  async function summaryStart(chatId: string): Promise<void> {
    const s = store;
    const chat = s?.getChat(chatId);
    const rt = env.runtime();
    if (!s || !chat || !rt || chat.providerId === null || chat.model === null) return;
    if (summary?.ctrl) return;
    const ai = env.settings();
    const provider = ai.providers.find((p) => p.id === chat.providerId);
    if (!provider) return;
    const params = modelParamsFor(ai, provider.id, chat.model);
    const context = await env.contextFor(provider.id, chat.model);
    // The model's own instructions go after the summary prompt, as in every other request to it.
    const h = resolveHarnessProfile(ai, provider, chat.model, context);
    const system = composeSystem(CHAT_SUMMARY_PROMPT, "", h.instructions, h.style).system;
    const room = inputRoom(provider.kind, params, context, system, fallbackInputChars(provider));
    const input = summaryInput(await s.loadMessages(chatId), room);
    const request = buildSummaryRequest(chat.model, input.text, params, system);
    const ctrl = new AbortController();
    const cur: ChatSummaryView & { ctrl: AbortController | null } = {
      chatId,
      state: "running",
      text: "",
      thinking: "",
      error: null,
      cut:
        input.kept < input.total || input.truncated
          ? {
              kept: input.kept,
              total: input.total,
              ...(input.truncated ? { partial: true } : {}),
            }
          : null,
      sent: JSON.stringify(request, null, 2),
      ctrl,
    };
    summary = cur;
    emit();
    const update = (patch: Partial<ChatSummaryView>): void => {
      if (summary !== cur) return;
      Object.assign(cur, patch);
      emit();
    };
    try {
      const res = await rt.run(
        { providerId: provider.id, model: chat.model, request },
        ctrl.signal,
        (e) => {
          if (e.type === "text") update({ text: cur.text + e.text });
          else if (e.type === "thinking") update({ thinking: capThinking(cur.thinking + e.text) });
        },
      );
      update({ state: "done", text: res.text, ctrl: null } as Partial<ChatSummaryView>);
    } catch (e) {
      const stopped = ctrl.signal.aborted || (isAiError(e) && e.kind === "aborted");
      update({
        state: stopped ? "stopped" : "error",
        error: stopped ? null : failure(e).message,
        ctrl: null,
      } as Partial<ChatSummaryView>);
    } finally {
      cur.ctrl = null;
      emit();
    }
  }

  async function save(chatId: string, title: string, body: string): Promise<string | null> {
    const s = store;
    if (!s?.getChat(chatId)) return null;
    try {
      const id = await env.saveNote(title, body, chatId);
      if (s.getChat(chatId)) await s.addSavedNote(chatId, id);
      return id;
    } catch {
      return null;
    }
  }

  const guard =
    <A extends unknown[]>(fn: (...a: A) => Promise<unknown>) =>
    (...a: A): void => {
      void fn(...a).catch(() => env.say("Something went wrong with the chat."));
    };

  const ctl: ChatController = {
    async start() {
      if (disposed) return;
      starting ??= (async () => {
        const backend = await opts.openBackend();
        const s = createChatStore({
          backend,
          ...(opts.locks ? { locks: opts.locks } : {}),
          lockName: opts.lockName,
          ...(opts.announce ? { announce: opts.announce } : {}),
          newId: opts.newId,
        });
        await s.load();
        if (isDisposed()) {
          s.close();
          return;
        }
        s.subscribe(emit);
        store = s;
        const first = s.chats()[0];
        if (first && openChat === null) {
          openChat = first.id;
          await s.loadMessages(first.id);
        }
        emit();
      })();
      await starting;
    },
    getState,
    subscribe(fn) {
      subs.add(fn);
      return () => subs.delete(fn);
    },
    refresh(chatId) {
      void store?.refresh(chatId);
    },
    openId: () => openChat,
    store: () => store,
    touch: emit,
    dispose() {
      disposed = true;
      for (const c of controllers.values()) c.abort();
      summary?.ctrl?.abort();
      store?.close();
      store = null;
      subs.clear();
    },
    view: guard(view),
    newChat: guard(newChat),
    send: async (chatId, text, web) => {
      try {
        return await send(chatId, text, web === true);
      } catch {
        return { ok: false, reason: "failed" };
      }
    },
    stop: (chatId) => controllers.get(chatId)?.abort(),
    retry: guard(retry),
    continueAnswer: guard(continueAnswer),
    attach(chatId) {
      const cur = env.currentNote();
      if (!cur) {
        env.say(env.text("noNote"));
        return;
      }
      const list = attachments.get(chatId) ?? [];
      if (list.some((a) => a.noteId.toUpperCase() === cur.id.toUpperCase())) return;
      attachments.set(chatId, [...list, { noteId: cur.id, title: cur.title }]);
      emit();
    },
    unattach(chatId, noteId) {
      attachments.set(
        chatId,
        (attachments.get(chatId) ?? []).filter((a) => a.noteId !== noteId),
      );
      emit();
    },
    insert: async (chatId, seq) => {
      try {
        return await insert(chatId, seq);
      } catch {
        return "failed";
      }
    },
    loadSent: (chatId, seq) => Promise.resolve(sent.get(keyOf(chatId, seq)) ?? null),
    setTarget(chatId, providerId, model) {
      void queued(async () => {
        await store?.update(chatId, { providerId, model });
      });
    },
    setExplore(chatId, on) {
      void queued(async () => {
        await store?.update(chatId, { explore: on });
      });
    },
    rename(chatId, title) {
      const t = title.trim();
      if (t === "") return;
      void queued(async () => {
        await store?.update(chatId, { title: t, titleByUser: true });
      });
    },
    trash: guard(async (chatId) => {
      await store?.trash(chatId);
      if (openChat === chatId) {
        openChat = store?.chats()[0]?.id ?? null;
        if (openChat !== null) await store?.loadMessages(openChat);
      }
      emit();
    }),
    restore: guard(async (chatId) => {
      await store?.restore(chatId);
    }),
    purge: guard(async (chatId) => {
      await store?.purge(chatId);
    }),
    emptyTrash: guard(async () => {
      await store?.emptyTrash();
    }),
    openCite: guard((noteId, quote) => env.openCite(noteId, quote)),
    loadModels: guard(async (providerId) => {
      const rt = env.runtime();
      if (!rt) return;
      const ctrl = new AbortController();
      const list = await rt.registry.get(env.settings(), providerId).listModels(ctrl.signal);
      models.set(
        providerId,
        list.map((m) => m.id),
      );
      emit();
    }),
    openModelSettings: (providerId, model) => env.openModelSettings(providerId, model),
    summaryStart: guard(summaryStart),
    summaryStop() {
      summary?.ctrl?.abort();
    },
    summaryClose() {
      summary?.ctrl?.abort();
      summary = null;
      emit();
    },
    save,
  };
  return ctl;
}
