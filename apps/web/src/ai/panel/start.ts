// `startAiJob`: the one entry point that turns "run this prompt on this context" into a queued job. Callers (the
// "Ask AI" dialog now, the skill runner later) do not know about providers: the target comes from the explicit
// options, then the skill's task preference, then the default provider; "Ask each time" opens a small picker.
// Nothing here writes to a note (AI output enters a note only on accept): the job's result is exposed through `getAiJobResult`.
import { isAgyEnabled } from "../agy-state";
import {
  applyModelParams,
  fallbackInputChars,
  fitInRoom,
  inputRoom,
  modelParamsFor,
  providerForTask,
  composeSystem,
  providerUsable,
  resolveHarnessProfile,
  splitForRoom,
  withWebSources,
  type AiChatRequest,
  type AiJobNotice,
  type AiModelParams,
  type AiProviderConfig,
  type AiSettings,
  type AiSuggestionParser,
  type AiSystemLayers,
  type ComposedSystem,
  type InputRoom,
  type ResolvedHarness,
} from "@postapad/core";
import { getPlatform } from "../../platform";
import type { NewJob } from "../jobs";
import { aiSettings } from "../gate";
import { modelContext } from "../model-facts";
import { usableWebMode } from "../web-mode";
import { getAiRuntime } from "./host";
import { openAiDialog } from "./state";

export interface AiJobContext {
  /** The note the context comes from (shown on the card), or null. */
  noteId: string | null;
  /** The text sent after the prompt (selection, note, ...); may be empty. */
  text: string;
}

export interface StartAiJobOptions {
  /** The skill this runs, or omitted for a free prompt. */
  skillId?: string;
  prompt: string;
  context: AiJobContext;
  providerId?: string;
  model?: string;
  /**
   * A system message, e.g. a skill's instructions; or a builder that makes it once the model is known, so the
   * fixed rules can follow the model's prompt style. The model's own instructions are added last either way.
   */
  system?: string | null | SystemBuilder;
  /** How the finished answer becomes a suggestion (see core `suggestion.ts`); omitted: text only. */
  toSuggestion?: AiSuggestionParser;
  /** Explore the notes with the read-only tools when the user turned exploring on; else `prompt` + context run as is. */
  harness?: { question: string; instructions?: string };
  /**
   * The user opted this run into web search (the skill's `web` key, or the Ask AI checkbox). It searches only when web
   * search is on in the settings and usable for the provider from this page; otherwise the card says it ran without.
   */
  web?: boolean;
  /** This job is one part of a long text sent in pieces. */
  part?: { group: string; index: number; count: number };
  /** The task can work through a long text in parts (said when only the start of it fits). */
  canSplit?: boolean;
}

/** Makes the system message for the model's harness: the task, the rules in its style and its own instructions. */
export type SystemBuilder = (h: ResolvedHarness) => ComposedSystem;

/** The options with the system message made concrete (see `buildSystem`). */
type ConcreteOptions = Omit<StartAiJobOptions, "system" | "harness" | "web"> & {
  system?: string | null;
};

export interface Target {
  providerId: string;
  model: string;
}

/** The skill id used for free prompts (task preferences are keyed by it). */
export const FREE_PROMPT_SKILL = "ask";

/** The provider and model to use, or null when the user has to choose ("Ask each time", or no model known). */
export function resolveTarget(ai: AiSettings, opts: StartAiJobOptions): Target | null {
  const skill = opts.skillId ?? FREE_PROMPT_SKILL;
  const providerId = opts.providerId ?? providerForTask(ai, skill);
  if (providerId === "ask") return null;
  const provider = ai.providers.find((p) => p.id === providerId);
  if (!provider || !providerUsable(provider, getPlatform().kind, isAgyEnabled())) return null;
  const pref = Object.hasOwn(ai.tasks, skill) ? ai.tasks[skill] : undefined;
  const model = opts.model ?? pref?.model ?? provider.model;
  if (!model) return null;
  return { providerId, model };
}

/** Room for the context in one request to the model, after the system message and the prompt. */
function roomFor(
  provider: Pick<AiProviderConfig, "kind" | "baseUrl">,
  opts: Pick<ConcreteOptions, "prompt" | "system">,
  params: AiModelParams,
  context: number | null,
): InputRoom {
  const fixed = `${opts.system ?? ""}\n${opts.prompt}`;
  return inputRoom(provider.kind, params, context, fixed, fallbackInputChars(provider));
}

/** Characters of the context that fit one request to the model (its whole length when it all fits). */
export function fittingChars(
  provider: Pick<AiProviderConfig, "kind" | "baseUrl">,
  opts: Pick<ConcreteOptions, "prompt" | "system" | "context">,
  params: AiModelParams,
  context: number | null,
): number {
  const room = roomFor(provider, opts, params, context);
  return fitInRoom(opts.context.text, room);
}

/**
 * The exact request: the prompt, then the context (cut to what fits the model's context window, `context` being
 * what the server reports for the model), with the model's parameters applied. No key is ever part of it.
 */
export function buildRequest(
  provider: Pick<AiProviderConfig, "kind" | "baseUrl">,
  opts: ConcreteOptions,
  model: string,
  params: AiModelParams = {},
  context: number | null = null,
  layers?: AiSystemLayers,
): AiChatRequest {
  const text = opts.context.text.slice(0, fittingChars(provider, opts, params, context));
  const content = text === "" ? opts.prompt : `${opts.prompt}\n\n---\n\n${text}`;
  return applyModelParams(
    {
      model,
      system: opts.system ?? null,
      messages: [{ role: "user", content }],
      maxTokens: null, // no limit unless the user set one for the model
      effort: null,
      stopSequences: [],
      ...(layers && opts.system ? { layers } : {}),
    },
    params,
  );
}

/**
 * The system message for `h`: a builder's three layers, or a plain text with the model's instructions after it.
 * `base` is the task and rules without the model's instructions (what an exploring run adds its tool rules to).
 */
export function buildSystem(
  system: StartAiJobOptions["system"],
  h: ResolvedHarness,
): { system: string | null; base: string | null; layers: AiSystemLayers | undefined } {
  if (typeof system === "function") {
    const c = system(h);
    return { system: c.system, base: c.base, layers: c.layers };
  }
  const task = system ?? "";
  if (h.instructions.trim() === "")
    return {
      system: system ?? null,
      base: system ?? null,
      layers: task === "" ? undefined : composeSystem(task, "", "", h.style).layers,
    };
  const c = composeSystem(task, "", h.instructions, h.style);
  return { system: c.system, base: task === "" ? null : task, layers: c.layers };
}

/**
 * Queues a job and returns its id, or null when AI is not available or the user dismissed the picker. Starting is
 * always the caller's explicit action (a click or a command), never automatic.
 */
export async function startAiJob(opts: StartAiJobOptions): Promise<string | null> {
  const target = await chooseTarget(opts);
  if (!target) return null;
  const live = getAiRuntime(); // the gate may have closed while the picker was open
  const job = await prepareJob(opts, target);
  if (!live || !job) return null;
  return live.jobs.enqueue(job).id;
}

/**
 * The job to queue for `opts` on `target`: the exact request, its notices and its harness. Null when AI is off or the
 * provider is gone. A chain run prepares one job per stage with this and queues them itself, one after the other.
 */
export async function prepareJob(opts: StartAiJobOptions, target: Target): Promise<NewJob | null> {
  const ai = aiSettings();
  const provider = ai.providers.find((p) => p.id === target.providerId);
  if (!getAiRuntime() || !provider) return null;
  const params = modelParamsFor(ai, target.providerId, target.model);
  const context = await contextFor(target);
  const h = resolveHarnessProfile(ai, provider, target.model, context);
  const built = buildSystem(opts.system, h);
  const { harness: wanted, web: wantsWeb, ...rest } = opts;
  const plain: ConcreteOptions = { ...rest, system: built.system };
  // A model whose harness settings turn tools off runs without exploring the notes, and the card says so.
  const total = opts.context.text.length;
  const sent = fittingChars(provider, plain, params, context);
  // Never cut silently: the card says how much was sent, and whether the task can work in parts.
  const notices: AiJobNotice[] =
    sent < total ? [{ kind: "input-cut", sent, total, canSplit: opts.canSplit ?? false }] : [];
  if (wanted !== undefined && h.tools === "off") notices.push({ kind: "tools-off" });
  // Web search, opt-in per run: native rides on the request (the provider searches); the endpoint is the app's own
  // `web_search` tool, which needs the tool loop (a model set to use no tools gets none).
  let web = wantsWeb === true ? usableWebMode(ai, provider.kind) : null;
  if (web === "endpoint" && h.tools === "off") web = null;
  if (wantsWeb === true && web === null) notices.push({ kind: "web-off" });
  const request = buildRequest(provider, plain, target.model, params, context, built.layers);
  const explore = wanted !== undefined && h.tools !== "off";
  const endpoint = web === "endpoint" ? ({ web: "endpoint" } as const) : {};
  return {
    skillId: opts.skillId ?? FREE_PROMPT_SKILL,
    providerId: target.providerId,
    model: target.model,
    noteId: opts.context.noteId,
    request:
      web === "native" ? { ...request, webSearch: { maxUses: ai.web.maxSearches } } : request,
    ...(opts.toSuggestion
      ? { toSuggestion: web === null ? opts.toSuggestion : withWebProvenance(opts.toSuggestion) }
      : {}),
    ...(explore
      ? {
          harness: {
            instructions: wanted.instructions ?? built.base ?? "",
            question: wanted.question,
            ...endpoint,
          },
        }
      : web === "endpoint"
        ? {
            // A web-only tool loop: the model gets the search tool, not the vault tools.
            harness: {
              instructions: built.base ?? "",
              question: request.messages[0]?.content ?? opts.prompt,
              web: "endpoint",
              noVault: true,
            },
          }
        : {}),
    ...(notices.length > 0 ? { notices } : {}),
    ...(opts.part ? { part: opts.part } : {}),
  };
}

/**
 * A parser for a run that may have used the web: a new note it proposes keeps the pages it relies on as a source list
 * (`[web:N]` markers become `[N]`), so the provenance stays in the note once the user accepts it.
 */
export function withWebProvenance(parse: AiSuggestionParser): AiSuggestionParser {
  return (result) => {
    const draft = parse(result);
    if (draft?.kind !== "new-note" || !result.web) return draft;
    return { ...draft, body: withWebSources(draft.body, result.web) };
  };
}

/** The provider and model for `opts`: from the settings, else the user's pick (null when dismissed or AI is off). */
async function chooseTarget(opts: StartAiJobOptions): Promise<Target | null> {
  if (!getAiRuntime()) return null;
  const target = resolveTarget(aiSettings(), opts);
  if (target) return target;
  return new Promise<Target | null>((resolve) => openAiDialog({ kind: "pick", opts, resolve }));
}

/** Numbers the groups of split jobs within the session. */
let splits = 0;

/** One piece of a long text: where it starts in the text, and its place among the pieces. */
export interface TextPiece {
  text: string;
  offset: number;
  index: number;
  count: number;
}

/**
 * Starts the task on `opts.context.text` in as many jobs as it takes: the text is cut into pieces that each fit one
 * request (at headings or paragraphs where possible), and `each` gives every piece's own options (its parser). One
 * piece runs as a plain job. Returns the job ids (empty when AI is off or the user dismissed the picker).
 */
export async function startSplitJobs(
  opts: StartAiJobOptions,
  each: (piece: TextPiece) => Partial<StartAiJobOptions>,
): Promise<string[]> {
  const target = await chooseTarget(opts);
  const ai = aiSettings();
  const provider = target && ai.providers.find((p) => p.id === target.providerId);
  if (!target || !provider) return [];
  const params = modelParamsFor(ai, target.providerId, target.model);
  const context = await contextFor(target);
  const system = buildSystem(
    opts.system,
    resolveHarnessProfile(ai, provider, target.model, context),
  );
  const texts = splitForRoom(
    opts.context.text,
    roomFor(provider, { prompt: opts.prompt, system: system.system }, params, context),
  );
  const group = `split-${Date.now().toString(36)}-${(splits++).toString(36)}`;
  const ids: string[] = [];
  let offset = 0;
  for (const [index, text] of texts.entries()) {
    const piece: TextPiece = { text, offset, index, count: texts.length };
    offset += text.length;
    const id = await startAiJob({
      ...opts,
      ...each(piece),
      ...target,
      context: { noteId: opts.context.noteId, text },
      ...(texts.length > 1 ? { part: { group, index, count: texts.length } } : {}),
    });
    if (id) ids.push(id);
  }
  return ids;
}

/** The model's context length as the server reports it, or null (unknown, unreachable, AI off). */
export async function contextFor(target: Target): Promise<number | null> {
  const runtime = getAiRuntime();
  if (!runtime) return null;
  try {
    return await modelContext(runtime.registry.get(aiSettings(), target.providerId), target.model);
  } catch {
    return null;
  }
}
