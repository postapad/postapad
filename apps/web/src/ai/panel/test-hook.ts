// E2E-only hook (production builds made with VITE_E2E=1, see main.tsx): lets a browser test remember a fake key for a
// provider and start a job through the public API. Nothing here exists in normal builds.
import { noteBody, textEditDraft, type AiSuggestionDraft } from "@postapad/core";
import { getActiveEditor } from "../../editor/commands";
import { getBindingStatus } from "../../editor/binding";
import { startAiJob, type StartAiJobOptions } from "./start";
import { getAiJobResult, webSecretStore } from "./host";
import { openChatsDb } from "../chat/db";
import { getChatController } from "../chat/host";
import { names } from "../../profiles/active";

/** Every record of the chats database as JSON text (tests scan it for the fake key). */
async function chatDump(): Promise<string> {
  const db = await openChatsDb(names().aiChatsDb);
  try {
    const all = async (store: string): Promise<unknown[]> =>
      await new Promise((resolve, reject) => {
        const r = db.transaction(store, "readonly").objectStore(store).getAll();
        r.onsuccess = () => resolve(r.result as unknown[]);
        r.onerror = () => reject(r.error ?? new Error("read failed"));
      });
    return JSON.stringify({ chats: await all("chats"), messages: await all("messages") });
  } finally {
    db.close();
  }
}

export interface SuggestionJobOptions {
  prompt: string;
  /** "replace": the answer replaces the first `find` in the open note's body (a text edit made on the text now).
   *  "json": the answer is a suggestion draft as JSON (cards). */
  kind: "replace" | "json";
  find?: string;
}

/** Starts a job whose answer becomes a suggestion, the way a skill does. */
function startSuggestionJob(o: SuggestionJobOptions): Promise<string | null> {
  const ed = getActiveEditor();
  const noteId = getBindingStatus().id;
  const text = ed?.getValue() ?? "";
  if (o.kind === "json")
    return startAiJob({
      prompt: o.prompt,
      context: { noteId, text: "" },
      toSuggestion: (r) => JSON.parse(r.text) as AiSuggestionDraft,
    });
  if (!noteId || o.find === undefined) return Promise.resolve(null);
  const at = noteBody(text).indexOf(o.find);
  if (at < 0) return Promise.resolve(null);
  const find = o.find;
  return startAiJob({
    prompt: o.prompt,
    context: { noteId, text: find },
    toSuggestion: (r) =>
      textEditDraft(text, noteId, [{ from: at, to: at + find.length, insert: r.text }]),
  });
}

export interface AiTestHook {
  /** Remembers a key for the provider the way the settings section will (sealed in IndexedDB). */
  setKey(providerId: string, key: string): Promise<void>;
  startAiJob(opts: StartAiJobOptions): Promise<string | null>;
  startSuggestionJob(opts: SuggestionJobOptions): Promise<string | null>;
  /** The job's state and its suggestion's answer (null: no such job). */
  /** The chat view state, or null while there is no chat controller (AI off). */
  chatState(): unknown;
  /** The chats database as JSON text, and its name. */
  chatDump(): Promise<string>;
  chatDbName(): string;
  jobState(id: string): { state: string; decision: string | null; hasSuggestion: boolean } | null;
}

export function installAiTestHook(): void {
  const hook: AiTestHook = {
    setKey: (providerId, key) => webSecretStore().set(`ai:${providerId}`, key),
    startAiJob,
    startSuggestionJob,
    chatState: () => getChatController()?.getState() ?? null,
    chatDump,
    chatDbName: () => names().aiChatsDb,
    jobState: (id) => {
      const r = getAiJobResult(id);
      return r && { state: r.state, decision: r.decision, hasSuggestion: r.suggestion !== null };
    },
  };
  (globalThis as unknown as { __postapadAi: AiTestHook }).__postapadAi = hook;
}
