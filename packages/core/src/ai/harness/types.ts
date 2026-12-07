// Contracts of the vault harness: a read-only tool loop over the vault with budgets and verified citations.
// Pure (no DOM, Node or Electron). The app supplies a `VaultReader`; nothing here can write to the vault.
import type { AbortSignalLike, AiMessage, AiStreamEvent, AiToolDef, AiWebResult } from "../types";

/** A note as listed by a tool: its id and display title. */
export interface VaultNoteInfo {
  id: string;
  title: string;
}

export interface VaultSearchHit extends VaultNoteInfo {
  /** A short piece of the note around the match (one line, plain text); "" when there is none. */
  snippet: string;
}

export interface VaultNoteText extends VaultNoteInfo {
  /** The note's exact source text (frontmatter included; the harness shows the body only). */
  text: string;
}

export interface VaultLabelCount {
  /** The label name as written (first spelling). */
  name: string;
  /** Number of notes that carry it. */
  count: number;
}

/**
 * Read-only access to the vault for the harness. Notes in the trash are not visible. Every list must come back
 * in a deterministic order (relevance, then a stable key), so a run never depends on timing. Order is explicit, never timing-based. Methods may
 * reject; the harness answers the tool call with an error instead of failing the run.
 */
export interface VaultReader {
  search(query: string, limit: number, signal: AbortSignalLike): Promise<VaultSearchHit[]>;
  /** null when there is no such note (or it is in the trash). Ids are matched case-insensitively. */
  readNote(id: string, signal: AbortSignalLike): Promise<VaultNoteText | null>;
  listLabels(signal: AbortSignalLike): Promise<VaultLabelCount[]>;
  notesWithLabel(label: string, limit: number, signal: AbortSignalLike): Promise<VaultNoteInfo[]>;
}

/** Limits of one run. Every one ends the tool phase; the model then answers from what it has read. */
export interface HarnessBudgets {
  /** Model requests in the run, the final answer included. */
  maxTurns: number;
  /** Tool calls in the whole run. */
  maxToolCalls: number;
  /** Tool calls answered per model turn; more are answered "not run". */
  maxCallsPerTurn: number;
  /** Characters of vault text put into tool results over the run. */
  maxReadChars: number;
  /** Characters one `read_note` result may carry. */
  maxCharsPerRead: number;
  /** `maxTokens` of each model request; null = no limit (only a value the user set is sent). */
  maxOutputTokens: number | null;
  /** Input + output tokens reported by the provider over the run. */
  maxTotalTokens: number;
}

/** Which budget ended the tool phase. */
export type HarnessLimit = "turns" | "tool-calls" | "read-chars" | "tokens";

export type HarnessStepStatus = "ok" | "error" | "repeated" | "not-run";

/** One answered tool call (for progress and the "what was sent" view). */
export interface HarnessStep {
  /** 0-based model turn that made the call. */
  turn: number;
  callId: string;
  name: string;
  input: Record<string, unknown> | null;
  status: HarnessStepStatus;
  /** Length of the result sent back. */
  resultChars: number;
}

export type HarnessCitationStatus =
  /** The note was read in this run and the quote (if any) is in the text that was shown. */
  | "verified"
  /** The note was not read with `read_note` in this run (or does not exist). */
  | "not-read"
  /** The note was read, but the quoted text is not in what was shown. */
  | "quote-not-found";

/** A citation in the answer, `[cite:ID]` or `[cite:ID "exact quote"]`. Offsets are into `HarnessResult.text`. */
export interface HarnessCitation {
  noteId: string;
  quote: string | null;
  from: number;
  to: number;
  status: HarnessCitationStatus;
  /** Title of the note when it was read; null otherwise. */
  title: string | null;
}

/** Exactly what went to the provider (no key): system prompt, tool definitions and the whole conversation. */
export interface HarnessTranscript {
  model: string;
  system: string;
  tools: AiToolDef[];
  messages: AiMessage[];
  steps: HarnessStep[];
}

export interface HarnessUsage {
  turns: number;
  toolCalls: number;
  readChars: number;
  inputTokens: number;
  outputTokens: number;
  /** The budget that ended the tool phase; null when the model answered on its own. */
  limit: HarnessLimit | null;
}

export interface HarnessResult {
  /** The final answer as the model wrote it (citations included as written). */
  text: string;
  /** Reasoning of all turns (shown collapsed, never inserted). */
  thinking: string;
  citations: HarnessCitation[];
  /** `max-tokens`: the answer was cut off at the output limit. */
  stop: "end" | "max-tokens";
  usage: HarnessUsage;
  transcript: HarnessTranscript;
  /** The largest context window a turn asked the server for, when the app chose it. */
  contextLength?: number;
  /** A turn whose input the server cut to fit its context (see `AiChatResult.inputCut`). */
  inputCut?: { promptTokens: number; contextLength: number };
  /** What the run's web searches found, when web search was on. */
  web?: AiWebResult;
}

export type HarnessEvent =
  | { type: "turn"; turn: number; final: boolean }
  | { type: "stream"; turn: number; event: AiStreamEvent }
  | { type: "tool"; step: HarnessStep };
