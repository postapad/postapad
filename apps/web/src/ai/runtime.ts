// The AI runtime: the one place that picks the platform's transport and key store and wires the provider registry
// and the job store. The UI calls `createAiRuntime` when settings change; while AI is off it builds nothing (AI stays invisible until configured).
import { isAgyEnabled } from "./agy-state";
import {
  AiError,
  chatWithRetry,
  createAnthropicProvider,
  createAgyProvider,
  createOllamaProvider,
  createOpenAiCompatibleProvider,
  fallbackInputChars,
  inputRoom,
  roomChars,
  harnessAllowed,
  harnessBudgets,
  resolveHarnessProfile,
  WEB_SEARCH_PROVIDER_ID,
  createSearxngSearcher,
  webEndpoint,
  type WebMode,
  runVaultHarness,
  isAiAvailable,
  type AiChatRequest,
  type AiChatResult,
  type AiHttpTransport,
  type AiMessage,
  type AiStreamEvent,
  type HarnessCitation,
  type HarnessStepStatus,
  type VaultNoteText,
  type AiKeyStore,
  type AiPlatform,
  type AiSettings,
  type VaultReader,
  type RetryDeps,
} from "@postapad/core";
import type { DesktopAi } from "../platform";
import { createAiFetchTransport } from "../net/ai-transport";
import { createDesktopKeyStore } from "./desktop-keys";
import { createDesktopTransport } from "./desktop-transport";
import { modelContext } from "./model-facts";
import { createJobStore, type JobRunner, type JobStore } from "./jobs";
import { createWebKeyStore } from "./keys";
import { createProviderRegistry, type ProviderRegistry } from "./registry";
import type { SecretStore } from "./secret-store";
import { t } from "../i18n";

export type AiRuntimePlatform =
  { kind: "web"; secrets: SecretStore } | { kind: "desktop"; ai: DesktopAi };

export interface AiRuntimeOptions {
  /** The current settings, read on every use so a changed base URL or model is seen at once. */
  settings: () => AiSettings;
  platform: AiRuntimePlatform;
  /** Replaces the retry clock (tests). */
  retry?: RetryDeps;
  /** Replaces the transport on either platform (tests). */
  transport?: AiHttpTransport;
  /** The window's key store; pass the same one on every rebuild so session-only keys survive settings changes. */
  keys?: AiKeyStore;
  /** Read-only access to the notes for skills that explore the vault. */
  vaultReader?: () => VaultReader;
  /** Shows a web search query before it leaves the app (endpoint mode): the query to run, or null to refuse and stop. */
  askWebQuery?: (query: string) => Promise<string | null>;
}

/** What one model run needs; the job store and the chat both go through `AiRuntime.run`. */
export interface AiRunInput {
  providerId: string;
  model: string;
  /** The exact request (the model's parameters already applied). */
  request: AiChatRequest;
  /** Explore the notes with the read-only tools (when the gate allows it); else `request` runs as is. */
  harness?: AiRunHarness;
  /** Web search chosen for this run (the harness carries the endpoint tool; native rides on `request.webSearch`). */
  web?: WebMode;
}

export interface AiRunHarness {
  instructions: string;
  /** The last user message of the exploring run. */
  question: string;
  /** Earlier plain turns, put before the question. */
  history?: AiMessage[];
  /** Notes the user attached: counted as read, so their quotes verify. */
  preseen?: VaultNoteText[];
  /** No vault tools: the run may only search the web (Dreaming sends just the notes it chose). */
  noVault?: boolean;
}

/** The result of a run; an exploring run adds its verified citations and a summary of its tool steps. */
export interface AiRunResult extends AiChatResult {
  citations?: HarnessCitation[];
  steps?: { name: string; status: HarnessStepStatus }[];
}

export interface AiRuntime {
  readonly registry: ProviderRegistry;
  readonly keys: AiKeyStore;
  readonly jobs: JobStore;
  /** Provider lookup, retry with backoff, the tool loop and timeouts in one place. Rejects with an `AiError`. */
  run(
    input: AiRunInput,
    signal: AbortSignal,
    onEvent: (e: AiStreamEvent) => void,
  ): Promise<AiRunResult>;
}

/** The reader of a run that may not look into the notes. */
const EMPTY_READER: VaultReader = {
  search: () => Promise.resolve([]),
  readNote: () => Promise.resolve(null),
  listLabels: () => Promise.resolve([]),
  notesWithLabel: () => Promise.resolve([]),
};

const realRetry: RetryDeps = {
  sleep: (ms, signal) =>
    new Promise<void>((resolve) => {
      if (signal.aborted) {
        resolve();
        return;
      }
      const done = (): void => {
        clearTimeout(timer);
        signal.removeEventListener("abort", done);
        resolve();
      };
      const timer = setTimeout(done, ms);
      signal.addEventListener("abort", done);
    }),
  random: () => Math.random(),
};

// One web key store per secret store (so per window): rebuilding the runtime must not drop session-only keys.
const webKeyStores = new WeakMap<SecretStore, AiKeyStore>();
export function webKeyStoreFor(secrets: SecretStore): AiKeyStore {
  let k = webKeyStores.get(secrets);
  if (!k) {
    k = createWebKeyStore(secrets);
    webKeyStores.set(secrets, k);
  }
  return k;
}

/** Null while AI is off or no provider is usable: no transport, key store, registry or job store exists then. */
export function createAiRuntime(opts: AiRuntimeOptions): AiRuntime | null {
  const kind: AiPlatform = opts.platform.kind;
  if (!isAiAvailable(opts.settings(), kind, isAgyEnabled())) return null;
  const getBase = (providerId: string): string | null =>
    providerId === WEB_SEARCH_PROVIDER_ID
      ? webEndpoint(opts.settings(), kind)
      : (opts.settings().providers.find((p) => p.id === providerId)?.baseUrl ?? null);

  let transport: AiHttpTransport;
  let keys: AiKeyStore;
  if (opts.platform.kind === "desktop") {
    transport = opts.transport ?? createDesktopTransport(opts.platform.ai, getBase);
    keys = opts.keys ?? createDesktopKeyStore(opts.platform.ai, getBase);
  } else {
    transport = opts.transport ?? createAiFetchTransport();
    keys = opts.keys ?? webKeyStoreFor(opts.platform.secrets);
  }

  const registry = createProviderRegistry({ transport, keys }, kind);
  registry.registerKind("anthropic", createAnthropicProvider());
  registry.registerKind("openai-compatible", createOpenAiCompatibleProvider());
  registry.registerKind("ollama", createOllamaProvider());
  if (opts.platform.kind === "desktop") {
    registry.registerKind("agy-cli", createAgyProvider(opts.platform.ai.agy));
  }
  const retry = opts.retry ?? realRetry;

  const run: AiRuntime["run"] = async (input, signal, onEvent) => {
    const { providerId, model, request, harness } = input;
    const webEnd = input.web === "endpoint" ? webEndpoint(opts.settings(), kind) : null;
    const provider = registry.get(opts.settings(), providerId);
    const ai = opts.settings();
    // A model whose harness settings turn tools off runs the plain request (the caller says why on the result).
    const toolsOk =
      harness !== undefined &&
      harnessAllowed(
        ai,
        { explore: true },
        provider,
        resolveHarnessProfile(ai, provider.config, model),
      );
    const noVault = harness?.noVault === true;
    if (harness && (noVault ? webEnd !== null : opts.vaultReader && (toolsOk || webEnd !== null))) {
      // The model profile the request was made with and the model's context size the reading budget; a limit the
      // user set for the answer applies to each turn.
      const params = request.params ?? {};
      const history = harness.history ?? [];
      const context = await modelContext(provider, model);
      const profile = resolveHarnessProfile(ai, provider.config, model, context);
      const room = inputRoom(
        provider.config.kind,
        params,
        context,
        `${harness.instructions}
${profile.instructions}
${harness.question}`,
        fallbackInputChars(provider.config),
      );
      const historyChars = history.reduce((n, m) => n + m.content.length, 0);
      const budgets = harnessBudgets(
        {
          kind: provider.config.kind,
          inputChars: Math.max(2_000, roomChars(room) - historyChars),
        },
        {
          ...profile.budgets,
          ...(params.maxOutputTokens === undefined
            ? {}
            : { maxOutputTokens: params.maxOutputTokens }),
        },
      );
      const res = await runVaultHarness({
        provider,
        model,
        settings: ai,
        skill: { explore: !noVault },
        instructions: harness.instructions,
        question: harness.question,
        ...(history.length > 0 ? { history } : {}),
        ...(harness.preseen ? { preseen: harness.preseen } : {}),
        reader: opts.vaultReader && !noVault ? opts.vaultReader() : EMPTY_READER,
        ...(webEnd !== null || request.webSearch
          ? {
              web: {
                ...(request.webSearch ? { native: request.webSearch } : {}),
                ...(webEnd !== null
                  ? {
                      endpoint: {
                        searcher: createSearxngSearcher({ transport, base: webEnd }),
                        maxSearches: ai.web.maxSearches,
                        // Without a way to ask, a run that must confirm each query gets no search tool.
                        askRequired: ai.web.askBeforeSearch,
                        ...(ai.web.askBeforeSearch && opts.askWebQuery
                          ? { ask: opts.askWebQuery }
                          : {}),
                      },
                    }
                  : {}),
              },
            }
          : {}),
        budgets,
        style: profile.style,
        modelInstructions: profile.instructions,
        params,
        signal,
        onEvent: (e) => {
          if (e.type === "stream") onEvent(e.event);
        },
      });
      return {
        model,
        text: res.text,
        thinking: res.thinking,
        stop: res.stop,
        usage: { inputTokens: res.usage.inputTokens, outputTokens: res.usage.outputTokens },
        verifiedNotes: res.citations.filter((c) => c.status === "verified").map((c) => c.noteId),
        citations: res.citations,
        steps: res.transcript.steps.map((st) => ({ name: st.name, status: st.status })),
        ...(res.web ? { web: res.web } : {}),
        ...(res.contextLength === undefined ? {} : { contextLength: res.contextLength }),
        ...(res.inputCut ? { inputCut: res.inputCut } : {}),
      };
    }
    return await chatWithRetry(provider, request, signal, onEvent, retry);
  };
  const runner: JobRunner = (job, signal, onEvent, harness) => {
    if (job.sent === null)
      throw new AiError("config", t("ai.error.noRequest", "The job has no request."));
    return run(
      {
        providerId: job.providerId,
        model: job.model,
        request: job.sent,
        ...(harness ? { harness } : {}),
        ...(harness?.web ? { web: harness.web } : {}),
      },
      signal,
      onEvent,
    );
  };
  const jobs = createJobStore({
    runner,
    available: () => isAiAvailable(opts.settings(), kind, isAgyEnabled()),
  });
  return { registry, keys, jobs, run };
}
