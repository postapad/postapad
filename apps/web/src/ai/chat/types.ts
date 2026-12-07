// What the chat UI renders and what its buttons do. The docked panel gets both from the main window's controller; the
// panel's own window gets a mirror of the state over the windows channel and sends every click back (one owner).
import type { AiChatMessage, AiChatSummary } from "@postapad/core";

/** A message as the UI shows it. `sent` (the exact request, never a key) exists for this session's finished answers. */
export interface ChatMessageView extends AiChatMessage {
  sent?: string;
  /** The exact request exists but was not copied here (the panel window asks for it when opened). */
  hasSent?: boolean;
}

export interface ChatTargetOption {
  providerId: string;
  name: string;
  /** Models known for the provider (its own default and what listing returned). */
  models: string[];
  /** The provider can call the note tools. */
  exploreOk: boolean;
  /** How a message to this provider may search the web (settings + provider), or null: the toggle is disabled. */
  webMode: "native" | "endpoint" | null;
}

export interface ChatOpenView {
  chat: AiChatSummary;
  messages: ChatMessageView[];
  /** Notes attached to the next message. */
  attachments: { noteId: string; title: string }[];
  /** A request of this chat is running in this window. */
  answering: boolean;
}

export interface ChatSummaryView {
  chatId: string;
  state: "running" | "done" | "error" | "stopped";
  text: string;
  thinking: string;
  error: string | null;
  /** "Only the last N messages were summarized": kept and total, when the input was cut. */
  cut: { kept: number; total: number; partial?: boolean } | null;
  sent: string | null;
}

export interface ChatViewState {
  ready: boolean;
  list: AiChatSummary[];
  trashed: AiChatSummary[];
  open: ChatOpenView | null;
  targets: ChatTargetOption[];
  /** `ai.explore` (the global switch) is on. */
  exploreOn: boolean;
  /** Web search is switched on in the settings (the per-message toggle is shown). */
  webOn: boolean;
  /** The main window has an editable note open: "Insert into note" can work. */
  canInsert: boolean;
  summary: ChatSummaryView | null;
  totalChars: number;
  large: boolean;
}

export const emptyChatState = (): ChatViewState => ({
  ready: false,
  list: [],
  trashed: [],
  open: null,
  targets: [],
  exploreOn: false,
  webOn: false,
  canInsert: false,
  summary: null,
  totalChars: 0,
  large: false,
});

export type SendResult =
  | { ok: true }
  | {
      ok: false;
      reason:
        | "busy"
        | "sending"
        | "no-target"
        | "empty"
        | "input-too-long"
        | "attach-too-long"
        | "too-long"
        | "unavailable"
        | "failed";
      tokens?: number;
      room?: number | null;
    };

export type InsertResult = "ok" | "no-note" | "failed";

/** The chat buttons. The docked panel calls the controller; the panel window sends messages to the main window. */
export interface ChatActions {
  /** Shows a chat (null: none, e.g. the list on a phone). */
  view(chatId: string | null): void;
  newChat(): void;
  /** `web`: this message may search the web (chosen for this message only). */
  send(chatId: string, text: string, web?: boolean): Promise<SendResult>;
  stop(chatId: string): void;
  retry(chatId: string, seq: number): void;
  continueAnswer(chatId: string, seq: number): void;
  /** Attaches the note open in the main window to the next message. */
  attach(chatId: string): void;
  unattach(chatId: string, noteId: string): void;
  insert(chatId: string, seq: number): Promise<InsertResult>;
  /** The exact request of an answer (never a key), or null when this session does not have it. */
  loadSent(chatId: string, seq: number): Promise<string | null>;
  setTarget(chatId: string, providerId: string, model: string): void;
  setExplore(chatId: string, on: boolean): void;
  rename(chatId: string, title: string): void;
  trash(chatId: string): void;
  restore(chatId: string): void;
  purge(chatId: string): void;
  emptyTrash(): void;
  /** Opens a cited note (and selects the quote when it is there). */
  openCite(noteId: string, quote: string | null): void;
  /** Lists the models of a provider (the answer arrives in `targets`). */
  loadModels(providerId: string): void;
  openModelSettings(providerId: string, model: string | null): void;
  summaryStart(chatId: string): void;
  summaryStop(): void;
  summaryClose(): void;
  /** Saves a note from the chat (transcript or summary) and links it; resolves with the new note's id or null. */
  save(chatId: string, title: string, body: string): Promise<string | null>;
}
