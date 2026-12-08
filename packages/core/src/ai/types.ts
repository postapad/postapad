// Contracts of the AI layer (pure types, no DOM, Node or Electron). Providers, transports, the job queue and the
// suggestion flow are implemented in the apps; every implementation codes against these shapes.
// Rules: no AI request unless a provider is configured and the user started a task; AI output becomes a
// suggestion and enters a note only on an explicit accept; keys never appear in settings, logs, exports or URLs.

import type { DreamSettings } from "./dream/types";

/**
 * How a provider is reached. `ollama` is Ollama's native API (`/api/chat`: every model option, context length,
 * keep-alive, thinking levels); `agy-cli` is the desktop-only local CLI (`agy -p`), run by the Electron main process.
 */
export const AI_PROVIDER_KINDS = ["anthropic", "openai-compatible", "ollama", "agy-cli"] as const;
export type AiProviderKind = (typeof AI_PROVIDER_KINDS)[number];

/** Which host runs the app; decides which endpoints and provider kinds are allowed. */
export type AiPlatform = "web" | "desktop";

/** A configured provider as stored in settings. Never holds the key (see `AiKeyStore`). */
export interface AiProviderConfig {
  /** Stable local id (`[a-z0-9][a-z0-9-]{0,39}`); keys and task choices refer to it. */
  id: string;
  /** User-visible label. */
  name: string;
  kind: AiProviderKind;
  /** The preset that prefilled this entry; informational only. */
  preset: string | null;
  /** Normalized endpoint base URL (no credentials, query or fragment); "" for `agy-cli`. */
  baseUrl: string;
  /** Model id chosen by the user or picked from the provider's list; null = not chosen yet. Never hardcoded. */
  model: string | null;
  /** Web: keep the key on this device (wrapped in IndexedDB). Default false = this session only. Desktop ignores it. */
  rememberKey: boolean;
}

/**
 * Generation parameters of a model. Every field is optional: absent = not sent, so the server or the model default
 * applies. Which fields a provider kind accepts, and their ranges, are in `AI_PARAM_SPECS` (params.ts).
 */
export interface AiModelParams {
  temperature?: number;
  topP?: number;
  topK?: number;
  minP?: number;
  /** Longest answer, in tokens (the request's `maxTokens`). */
  maxOutputTokens?: number;
  /** Context window in tokens: sent to Ollama (`num_ctx`); for every kind it sizes the text put into a request. */
  contextLength?: number;
  seed?: number;
  stop?: string[];
  presencePenalty?: number;
  frequencyPenalty?: number;
  repeatPenalty?: number;
  repeatLastN?: number;
  /** Reasoning depth: Claude `output_config.effort`, OpenAI `reasoning_effort`. */
  effort?: "none" | "minimal" | "low" | "medium" | "high" | "xhigh" | "max";
  /** Ollama `think`: `on`, `off`, or a level the model lists (`low`, `high`, ...). */
  think?: string;
  /** Ollama `keep_alive`: a duration (`5m`, `1h`), seconds, `-1` (stay loaded) or `0` (unload at once). */
  keepAlive?: string;
  numKeep?: number;
  numBatch?: number;
  numGpu?: number;
  mainGpu?: number;
  numThread?: number;
  useMmap?: boolean;
  draftNumPredict?: number;
  /** Ollama: cut old messages when the prompt exceeds the context. */
  truncate?: boolean;
  /** Ollama: shift the context instead of failing when it fills up. */
  shift?: boolean;
  /** Ollama, provider-wide: the largest context window used automatically when no context length is set. */
  autoContextMax?: number;
  /** Provider-wide: the longest text input in characters, instead of sizing it from the model's context. */
  inputChars?: number;
  /** Provider-wide: minutes to wait for the server to start answering. */
  startTimeout?: number;
  /** Provider-wide: minutes to wait while the answer has paused. */
  idleTimeout?: number;
}

/** How much of the fixed prompt text a model gets: `compact` is shorter and shows examples, for small local models. */
export type AiHarnessStyle = "auto" | "full" | "compact";
/** `off`: this model never explores the notes with tools. */
export type AiHarnessTools = "auto" | "off";
/** The harness budgets a model's settings may override. */
export const AI_HARNESS_BUDGET_KEYS = [
  "maxTurns",
  "maxToolCalls",
  "maxCallsPerTurn",
  "maxReadChars",
  "maxCharsPerRead",
  "maxTotalTokens",
] as const;
export type AiHarnessBudgetKey = (typeof AI_HARNESS_BUDGET_KEYS)[number];

/**
 * Per-model harness settings. Every field is optional: an absent field falls back to the provider-wide profile
 * (`model: null`), then to the default (see `resolveHarnessProfile`).
 */
export interface AiHarnessSettings {
  style?: AiHarnessStyle;
  /** Appended after the fixed prompt text of every request to the model (at most `AI_HARNESS_INSTRUCTION_CHARS`). */
  instructions?: string;
  tools?: AiHarnessTools;
  budgets?: Partial<Record<AiHarnessBudgetKey, number>>;
}

/** Longest per-model instruction text, in characters. */
export const AI_HARNESS_INSTRUCTION_CHARS = 4_000;

/** Settings stored for one model of one provider; `model: null` = the provider-wide fallback. */
export interface AiModelProfile {
  provider: string;
  model: string | null;
  params: AiModelParams;
  /** Harness settings of the model; absent = none. */
  harness?: AiHarnessSettings;
}

/** Per-skill choice: the default provider, ask every time, or a provider id; model null = the provider's model. */
export interface AiTaskPref {
  provider: string;
  model: string | null;
}

/** The `ai` field of the app settings. Default: off, no providers, so the AI UI stays hidden and nothing is sent. */
export interface AiSettings {
  /** Master switch. Configured providers are kept while it is off. */
  enabled: boolean;
  providers: AiProviderConfig[];
  /** Provider id used when a task says "default"; null = ask for every task. */
  defaultProvider: string | null;
  /** Keyed by skill id. */
  tasks: Record<string, AiTaskPref>;
  /** Optional entry points; the AI menu exists whenever AI is available. Off by default. */
  quickAccess: { contextMenu: boolean; selection: boolean };
  /** Let a skill explore the vault with read-only tools (budgeted). Off by default. */
  explore: boolean;
  /** Ask for a title in the background for a note without a proper one, once the user has left it. Off by default. */
  autoTitle: boolean;
  /** Generation parameters per provider + model; a job uses the profile of the model it runs on. */
  profiles: AiModelProfile[];
  /** Web search for the AI, opt-in and chosen again for every run (see web.ts). Off by default. */
  web: AiWebSettings;
  /** Dreaming (user-started proposals over chosen notes, see dream/). Off by default. */
  dream: DreamSettings;
}

/**
 * Web search settings. `mode` is the preferred way: `native` = the provider's own search tool (Anthropic only; the
 * search runs at the provider), `endpoint` = a search server the user runs (SearXNG), queried by the app.
 */
export interface AiWebSettings {
  enabled: boolean;
  mode: "native" | "endpoint";
  /** Normalized base URL of the SearXNG server; "" = none. Never holds a key (the URL rules refuse credentials and queries). */
  endpoint: string;
  /** Endpoint mode: show every query and wait for Allow / Edit / Stop before it leaves the app. Default true. */
  askBeforeSearch: boolean;
  /** Most searches in one run (native: `max_uses`). */
  maxSearches: number;
}

/**
 * A web page the AI used, in the shape a later feature can cite: where it is, what it is called and the words that
 * support the claim. `snippet` is text taken from the page or the search result (never written by the model);
 * "" when the provider gave none. `cited` = the answer relies on it (a citation or a `[web:N]` marker).
 */
export interface AiWebSource {
  url: string;
  title: string;
  snippet: string;
  via: "native" | "endpoint";
  cited: boolean;
}

/** What the web searches of one answer produced. */
export interface AiWebResult {
  /** In the order they were found; `[web:N]` in an answer refers to N = position + 1. */
  sources: AiWebSource[];
  /** The searches that ran, as sent to the search. */
  queries: string[];
  /** Provider-reported search failures (short codes), shown to the user. */
  errors: string[];
}

// ---------------------------------------------------------------------------------------------------------------
// Requests and streaming

/** A tool the model may call (only read-only tools exist: the vault harness). `inputSchema` is a JSON Schema object. */
export interface AiToolDef {
  name: string;
  description: string;
  inputSchema: Record<string, unknown>;
}

/** A tool call the model made. `input` is null when the arguments were not a JSON object (answered as an error). */
export interface AiToolCall {
  /** Provider-given id (generated `call_<n>` when the server gives none); results refer to it. */
  id: string;
  name: string;
  input: Record<string, unknown> | null;
}

/** The answer to one tool call, sent back in the next user message. */
export interface AiToolResult {
  callId: string;
  content: string;
  isError: boolean;
}

/**
 * One conversation message. Plain text by default. With tools: an assistant message carries the calls it made
 * (and `replay`, the provider's own content to send back unchanged, e.g. Claude thinking blocks with signatures);
 * the next user message carries one result per call, then optional text (e.g. "budget used up").
 */
export interface AiMessage {
  role: "user" | "assistant";
  content: string;
  toolCalls?: AiToolCall[];
  toolResults?: AiToolResult[];
  /** Opaque, read only by the adapter that produced it; other adapters rebuild from `content` + `toolCalls`. */
  replay?: unknown;
}

/** Provider-neutral chat request. Adapters map it; fields a provider does not support are dropped by the adapter. */
export interface AiChatRequest {
  model: string;
  system: string | null;
  messages: AiMessage[];
  /**
   * Longest answer in tokens, thinking included, or null for no limit: only a value the user set for the model is
   * sent. Claude requires one, so its adapter sends the model's own maximum when this is null.
   */
  maxTokens: number | null;
  /** Reasoning depth hint; adapters map it (Claude effort) or ignore it. */
  effort: AiModelParams["effort"] | null;
  stopSequences: string[];
  /** Tools the model may call; absent or empty = a plain chat. */
  tools?: AiToolDef[];
  /** `none` keeps the tools defined (history may hold calls) but asks for a plain answer. Default `auto`. */
  toolChoice?: "auto" | "none";
  /**
   * The model profile applied to this request (see `applyModelParams`); adapters send the fields their kind
   * accepts. `maxOutputTokens`, `stop` and `effort` are already folded into the fields above.
   */
  params?: AiModelParams;
  /**
   * Tokens the whole conversation is expected to need (a tool loop that will read notes), so a server that sizes
   * its context per request picks one size for every turn instead of growing (and reloading) turn by turn.
   */
  contextHint?: number;
  /** How `system` was put together (shown in "what was sent"); adapters ignore it. */
  layers?: AiSystemLayers;
  /** Let the provider search the web itself (Anthropic server tool); an adapter without one ignores it. */
  webSearch?: { maxUses: number };
}

/** The three parts of a system prompt, in order, as character counts: the task, the fixed rules, the model's own text. */
export interface AiSystemLayers {
  /** The task: the skill's prompt (or the chat's base prompt). */
  task: number;
  /** The fixed rules (answer format, tool rules) in the model's style; 0 when there are none. */
  rules: number;
  /** The model's own instructions (device setting), last; 0 when there are none. */
  model: number;
  style: "full" | "compact";
}

export type AiStopReason =
  | "end"
  | "max-tokens"
  | "stop-sequence"
  | "refusal"
  /** The model stopped to call tools (`AiChatResult.toolCalls`). */
  | "tool-use"
  | "other";

export interface AiUsage {
  inputTokens: number;
  outputTokens: number;
}

/** Events a provider emits while a request streams, in order: start, then text/thinking/usage, then stop. */
export type AiStreamEvent =
  | { type: "start"; model: string }
  | { type: "text"; text: string }
  /** Model reasoning (summarized for Claude, `<think>` blocks for local models); shown collapsed, never inserted. */
  | { type: "thinking"; text: string }
  | { type: "usage"; usage: AiUsage }
  | { type: "stop"; reason: AiStopReason };

export interface AiChatResult {
  model: string;
  text: string;
  thinking: string;
  stop: AiStopReason;
  usage: AiUsage | null;
  /** Set when the request had tools: the calls in the order the model made them (may be empty). */
  toolCalls?: AiToolCall[];
  /** Set when the request had tools: what to put in `AiMessage.replay` of the assistant message. */
  replay?: unknown;
  /** Set when the request allowed a provider-side web search. */
  web?: AiWebResult;
  /** Set by a vault harness run: ids of the notes the answer cites and whose quotes were verified in the run. */
  verifiedNotes?: string[];
  /** The context window the request asked the server for, when the app chose it (Ollama `num_ctx`). */
  contextLength?: number;
  /**
   * The server read far fewer tokens than were sent and stopped at its context limit: it dropped part of the input
   * (only when the user turned the server's own truncation on).
   */
  inputCut?: { promptTokens: number; contextLength: number };
}

export interface AiModelInfo {
  id: string;
  /** Display name when the provider gives one. */
  name: string | null;
  /** Largest context window in tokens, when the provider lists it. */
  contextLength?: number;
  /** Largest answer in tokens, when the provider lists it. */
  maxOutputTokens?: number;
}

/** What a provider says about one model; shown as placeholders and limits next to the parameters. */
export interface AiModelDetails {
  id: string;
  /** Largest context window the model supports, in tokens; null when unknown. */
  contextLength: number | null;
  /** Largest answer in tokens; null when unknown. */
  maxOutputTokens: number | null;
  /** The model's own defaults (e.g. Ollama Modelfile parameters); only known fields. */
  defaults: AiModelParams;
  /** Thinking values the model accepts (Ollama: `on`/`off` plus levels); null when it does not think or is unknown. */
  thinkValues: string[] | null;
  /** The model's default thinking value; null when unknown. */
  thinkDefault: string | null;
  /** Capability names as the provider reports them (`tools`, `thinking`, `vision`, ...). */
  capabilities: string[];
}

/** The part of `AbortSignal` the AI layer needs (core has no DOM types). A real `AbortSignal` satisfies it. */
export interface AbortSignalLike {
  readonly aborted: boolean;
  addEventListener(type: "abort", listener: () => void): void;
  removeEventListener(type: "abort", listener: () => void): void;
}

// ---------------------------------------------------------------------------------------------------------------
// Transport: how an adapter's HTTP request leaves the app

/**
 * Stands in for the key in request headers on the desktop: the renderer never holds the key, the main process
 * replaces this value with the stored key for `providerId`, and only for URLs inside that provider's base URL.
 */
export const AI_KEY_PLACEHOLDER = "postapad-ai-key-placeholder";

export interface AiHttpRequest {
  /** The provider the request is for; the desktop main process checks `url` against its base URL. */
  providerId: string;
  method: "GET" | "POST";
  url: string;
  headers: Record<string, string>;
  body: string | null;
  /** The user's waits for this provider; the transport's defaults otherwise. */
  timeouts?: { firstByteMs?: number; idleMs?: number };
}

export interface AiHttpResponse {
  status: number;
  /** Lower-case header names. */
  headers: Readonly<Record<string, string>>;
  /** Decoded UTF-8 text chunks as they arrive. */
  body: AsyncIterable<string>;
}

/** Web: the app's network module; desktop: IPC to the main process. Rejects with an `AiError`. */
export type AiHttpTransport = (
  req: AiHttpRequest,
  signal: AbortSignalLike,
) => Promise<AiHttpResponse>;

/** Where keys live. Web: memory, or wrapped in IndexedDB when remembered; desktop: main process + OS keychain. */
export interface AiKeyStore {
  /** True when a key is stored for the provider (the key itself may not be readable, e.g. on the desktop). */
  has(providerId: string): Promise<boolean>;
  set(providerId: string, key: string, remember: boolean): Promise<void>;
  remove(providerId: string): Promise<void>;
  /** The value to put in the auth header: the key (web) or `AI_KEY_PLACEHOLDER` (desktop); null when none. */
  forRequest(providerId: string): Promise<string | null>;
}

/** One configured provider, ready to use. Implemented per kind in the apps; registered in a provider registry. */
export interface AiProvider {
  readonly config: AiProviderConfig;
  listModels(signal: AbortSignalLike): Promise<AiModelInfo[]>;
  /** Details of one model (limits, defaults); absent when the provider cannot tell. */
  describeModel?(model: string, signal: AbortSignalLike): Promise<AiModelDetails>;
  /** Streams events to `onEvent` and resolves with the whole result; rejects with an `AiError`. */
  chat(
    req: AiChatRequest,
    signal: AbortSignalLike,
    onEvent: (e: AiStreamEvent) => void,
  ): Promise<AiChatResult>;
}

export interface AiProviderDeps {
  transport: AiHttpTransport;
  keys: AiKeyStore;
}

export type AiProviderFactory = (config: AiProviderConfig, deps: AiProviderDeps) => AiProvider;

// ---------------------------------------------------------------------------------------------------------------
// Jobs

export interface AiJobError {
  kind: string;
  message: string;
  /** A timeout: which wait ran out and how long it was. */
  wait?: { which: "first-byte" | "idle"; ms: number };
  /** The input did not fit the server's context: its size and the context, in tokens, when the server said. */
  tokens?: { input: number; context: number };
}

export type AiJobNotice =
  /** Only the start of the text was sent; `canSplit` says whether this task can work through it in parts. */
  | { kind: "input-cut"; sent: number; total: number; canSplit: boolean }
  /** The server dropped part of the input to fit its context. */
  | { kind: "server-cut"; promptTokens: number; contextLength: number }
  /** The answer stopped at the length limit (the user's limit, the model's maximum or a full context). */
  | { kind: "length-cut" }
  /** The model's settings turn exploring the notes off, so the run used no tools. */
  | { kind: "tools-off" }
  /** The run asked for web search but none is usable for its provider here, so it ran without the web. */
  | { kind: "web-off" };

export const AI_JOB_STATES = ["queued", "running", "done", "error", "cancelled"] as const;
export type AiJobState = (typeof AI_JOB_STATES)[number];

/** A task run, kept as plain data (mirrorable to other windows). Order is `seq`, never a clock. */
export interface AiJob {
  id: string;
  /** Monotonic per queue; the only ordering key. */
  seq: number;
  skillId: string;
  providerId: string;
  model: string;
  /** The note the job works on, when there is one. */
  noteId: string | null;
  state: AiJobState;
  /** Streamed output so far. */
  text: string;
  thinking: string;
  /** Exactly what was sent ("what was sent" view); never contains the key. */
  sent: AiChatRequest | null;
  error: AiJobError | null;
  /** Things the user should know about the input or the answer (shown on the card). */
  notices?: AiJobNotice[];
  /** This job is one part of a long text sent in pieces. */
  part?: { group: string; index: number; count: number };
  /** The context window the server was asked for, when the app chose it. */
  contextLength?: number;
  /** A plain text answer (no suggestion, no tool loop): one cut off at the length limit can be continued. */
  continuable?: boolean;
  /**
   * What the finished job proposes (see suggestion.ts), or null. Plain data like the rest of the job; nothing in it
   * is applied until the user accepts it.
   */
  suggestion: AiSuggestion | null;
  /** The user's answer to `suggestion`; null while it waits. */
  decision: AiSuggestionDecision | null;
  /** Set on a chain run (the parent) and on each of its stage jobs. */
  chain?: AiJobChain;
  /** What the run found on the web (queries, sources, errors), when it searched. */
  web?: AiWebResult;
}

/** One stage of a chain as the parent card lists it. */
export interface AiChainStageInfo {
  skillId: string;
  role: AiSkillRole;
  providerId: string;
  model: string;
}

/** What a check stage found wrong. */
export interface AiChainIssue {
  quote: string;
  problem: string;
}

/**
 * A chain run is a parent job (it holds no provider slot and has no request) with one child job per stage run.
 * Children are queued one at a time, each only after the one before it finished.
 */
export type AiJobChain =
  | {
      kind: "parent";
      stages: AiChainStageInfo[];
      /** The stage runs started so far, in order (a retried stage appears twice). */
      children: { jobId: string; stage: number; attempt: number }[];
      /** A check found issues and the chain stopped there; the card shows them with the draft. */
      stopped?: { stage: number; issues: AiChainIssue[] };
    }
  | { kind: "stage"; parentId: string; stage: number; attempt: number };

// ---------------------------------------------------------------------------------------------------------------
// Suggestions: the only way AI output reaches a note (applied on an explicit accept)

/**
 * Replace [from, to) with `insert`; `expected` is the text the range had when the job started. In a `text-edit`
 * suggestion the offsets are UTF-16 offsets into the note body (the text after the BOM and frontmatter).
 */
export interface AiTextEdit {
  from: number;
  to: number;
  expected: string;
  insert: string;
}

interface SuggestionBase {
  id: string;
  jobId: string;
}

export type AiSuggestion =
  /** `base` = `textHash` of the note body the edits were made against (stale check, see suggestion.ts). */
  | (SuggestionBase & { kind: "text-edit"; noteId: string; base: string; edits: AiTextEdit[] })
  | (SuggestionBase & {
      kind: "labels";
      noteId: string;
      add: string[];
      remove: string[];
      /** Also move the note into this existing group (`""` = out of its group); absent: no move. */
      move?: string;
    })
  | (SuggestionBase & {
      kind: "links";
      links: { fromNoteId: string; toNoteId: string; anchor: string; reason: string }[];
    })
  | (SuggestionBase & { kind: "new-note"; title: string; body: string })
  /** Titles for a note, the main one first; `base` = `textHash` of the body they were made for (stale check). */
  | (SuggestionBase & { kind: "title"; noteId: string; base: string; titles: string[] })
  /** Display-only answer (copy button); never written anywhere. */
  | (SuggestionBase & { kind: "text"; text: string });

export type AiSuggestionDecision = "accepted" | "rejected";

// ---------------------------------------------------------------------------------------------------------------
// Skills

// "previous" is for a chain stage: the output of the stage before it (skill file format 2).
export const AI_SKILL_INPUTS = ["selection", "note", "notes", "vault", "previous"] as const;
export type AiSkillInput = (typeof AI_SKILL_INPUTS)[number];
export const AI_SKILL_OUTPUTS = ["edit", "text", "labels", "links", "note"] as const;
export type AiSkillOutput = (typeof AI_SKILL_OUTPUTS)[number];

/** What a stage does in a chain: rewrite its input, or judge it (a check answers ok or a list of issues). */
export const AI_SKILL_ROLES = ["transform", "check"] as const;
export type AiSkillRole = (typeof AI_SKILL_ROLES)[number];

/** A skill: an editable prompt file plus what it reads and what kind of suggestion it produces. */
export interface AiSkillDef {
  id: string;
  name: string;
  description: string;
  input: AiSkillInput;
  output: AiSkillOutput;
  /** May use the read-only vault tools (only when `AiSettings.explore` is on too). */
  explore: boolean;
  /** May search the web (only when web search is on in the settings; absent = no). */
  web?: boolean;
  /** Skills run after this one, in order, each on the previous output (a chain). Empty for a plain skill. */
  then: string[];
  /** In a chain: `check` stages answer {ok, issues} and can stop the chain. */
  role: AiSkillRole;
  /** A `check` stage that finds issues may send the stage before it back once (0 or 1). */
  retry: number;
  /** System prompt template; `{placeholders}` are filled by `fillTemplate`. */
  prompt: string;
}
