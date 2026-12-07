// The vault harness loop: model <-> read-only vault tools, with budgets, abort and verified citations.
// Order is explicit, never timing-based: one model request at a time, tool calls answered one by one in the order the model
// made them, no timers. Nothing here writes to the vault; the answer is returned for display only. AI stays invisible until configured; output enters a note only on accept.
import { abortedError } from "../adapters/sse";
import { AiError } from "../errors";
import type {
  AbortSignalLike,
  AiChatRequest,
  AiMessage,
  AiModelParams,
  AiProvider,
  AiSettings,
  AiSkillDef,
  AiToolResult,
} from "../types";
import { CHARS_PER_TOKEN, estimateTokens } from "../context";
import { applyModelParams } from "../params";
import { harnessSupportsKind } from "./budgets";
import { CITE_SYNTAX, verifyCitations } from "./cite";
import { HARNESS_TOOLS, VaultToolSession } from "./tools";
import type {
  HarnessBudgets,
  HarnessEvent,
  HarnessLimit,
  HarnessResult,
  HarnessStep,
  VaultNoteText,
  VaultReader,
} from "./types";

/**
 * True when a skill may explore the vault: AI on, the exploration switch on, the skill asks for tools and the
 * provider can make tool calls. Off by default (`AiSettings.explore` defaults to false).
 */
export function harnessAllowed(
  ai: Pick<AiSettings, "enabled" | "explore">,
  skill: Pick<AiSkillDef, "explore">,
  provider: Pick<AiProvider, "config">,
): boolean {
  return ai.enabled && ai.explore && skill.explore && harnessSupportsKind(provider.config.kind);
}

/** The fixed part of the system prompt (code, English). `{maxTurns}` etc. are filled per run. */
export function harnessSystemPrompt(b: HarnessBudgets): string {
  return [
    "You can explore the user's notes with read-only tools: search_notes, read_note, outline, list_labels, notes_with_label.",
    `You have at most ${b.maxTurns - 1} rounds of tool calls and ${b.maxToolCalls} calls in total, so plan: search first, read only what you need (use outline and line ranges for long notes).`,
    `Cite every statement taken from a note as ${CITE_SYNTAX}, using the id given by the tools and words copied exactly from text you read with read_note. Only notes you read with read_note in this conversation can be cited. Never invent ids or quotes.`,
    "If the notes do not answer the question, say so.",
    "Answer in the language of the user's text.",
  ].join("\n");
}

export interface HarnessRunInput {
  provider: AiProvider;
  model: string;
  /** For the gate: the run is refused unless `harnessAllowed`. */
  settings: Pick<AiSettings, "enabled" | "explore">;
  skill: Pick<AiSkillDef, "explore">;
  /** The skill's filled prompt: the task. Put before the harness rules in the system prompt. */
  instructions: string;
  /** The user's question or task input (the last user message). */
  question: string;
  /** Earlier plain turns of a conversation, put before the question (no tool calls). */
  history?: AiMessage[];
  /** Notes the user attached: counted as read, so quotes from them verify (not counted in the reading budget). */
  preseen?: VaultNoteText[];
  reader: VaultReader;
  budgets: HarnessBudgets;
  effort?: AiChatRequest["effort"];
  /** The model's parameters, applied to every turn (the output limit comes from `budgets`). */
  params?: AiModelParams;
  signal: AbortSignalLike;
  onEvent?: (e: HarnessEvent) => void;
}

/** Tool calls, short answers and tool-result framing per turn (for the context estimate). */
const TURN_TOKENS = 512;

const callKey = (name: string, input: Record<string, unknown> | null): string => {
  if (input === null) return `${name}:null`;
  const keys = Object.keys(input).sort();
  return `${name}:${JSON.stringify(keys.map((k) => [k, input[k]]))}`;
};

const LIMIT_TEXT: Record<HarnessLimit, string> = {
  turns: "the number of tool rounds",
  "tool-calls": "the number of tool calls",
  "read-chars": "the amount of note text",
  tokens: "the token budget",
};

/** Runs the loop to a final answer. Rejects with an `AiError` (`aborted` on cancel; never a partial answer). */
export async function runVaultHarness(input: HarnessRunInput): Promise<HarnessResult> {
  const { provider, model, budgets: b, signal, reader } = input;
  const emit = input.onEvent ?? ((): void => undefined);
  if (!harnessAllowed(input.settings, input.skill, provider)) {
    throw new AiError(
      harnessSupportsKind(provider.config.kind) ? "config" : "unsupported",
      "Exploring the notes is off for this skill or provider.",
    );
  }
  if (input.question.trim() === "") throw new AiError("config", "There is no question to answer.");

  const system = [input.instructions.trim(), harnessSystemPrompt(b)]
    .filter((s) => s !== "")
    .join("\n\n");
  const tools = HARNESS_TOOLS.map((t) => ({ ...t }));
  const history = input.history ?? [];
  const messages: AiMessage[] = [
    ...history.map((m) => ({ ...m })),
    { role: "user", content: input.question },
  ];
  const steps: HarnessStep[] = [];
  const session = new VaultToolSession(reader, b.maxReadChars, b.maxCharsPerRead);
  session.preseed(input.preseen ?? []);
  // Everything the run may put into the conversation, so a server that sizes its context per request picks one
  // size for the whole run.
  const contextHint =
    estimateTokens(system) +
    estimateTokens(input.question) +
    history.reduce((n, m) => n + estimateTokens(m.content), 0) +
    Math.ceil(b.maxReadChars / CHARS_PER_TOKEN) +
    b.maxTurns * TURN_TOKENS;
  const seenCalls = new Set<string>();
  let toolCalls = 0;
  let inputTokens = 0;
  let outputTokens = 0;
  let thinking = "";
  let limit: HarnessLimit | null = null;
  let contextLength: number | undefined;
  let inputCut: HarnessResult["inputCut"];

  const check = (): void => {
    if (signal.aborted) throw abortedError();
  };

  for (let turn = 0; ; turn++) {
    check();
    // The last allowed turn, or a budget already used up: tools stay defined (history holds calls) but the
    // model is asked for a plain answer.
    if (limit === null && turn >= b.maxTurns - 1) limit = "turns";
    const final = limit !== null;
    emit({ type: "turn", turn, final });
    const req: AiChatRequest = {
      ...applyModelParams(
        {
          model,
          system,
          messages: [...messages],
          maxTokens: b.maxOutputTokens,
          effort: input.effort ?? null,
          stopSequences: [],
          tools,
          toolChoice: final ? "none" : "auto",
        },
        input.params ?? {},
      ),
      maxTokens: b.maxOutputTokens,
      contextHint,
    };
    const res = await provider.chat(req, signal, (event) => emit({ type: "stream", turn, event }));
    check();
    if (res.contextLength !== undefined)
      contextLength = Math.max(contextLength ?? 0, res.contextLength);
    if (res.inputCut) inputCut = res.inputCut;
    if (res.thinking !== "") thinking += (thinking === "" ? "" : "\n\n") + res.thinking;
    if (res.usage) {
      inputTokens += res.usage.inputTokens;
      outputTokens += res.usage.outputTokens;
    }
    const calls = res.toolCalls ?? [];
    messages.push({
      role: "assistant",
      content: res.text,
      ...(calls.length > 0 ? { toolCalls: calls } : {}),
      ...(res.replay !== undefined ? { replay: res.replay } : {}),
    });

    if (calls.length > 0 && res.stop === "max-tokens") {
      throw new AiError("bad-response", "The model was cut off while calling a tool.");
    }
    if (calls.length === 0 || final) {
      // A model that still calls tools after the budget ran out: keep its text if it wrote any.
      if (res.text.trim() === "") {
        throw new AiError(
          "bad-response",
          calls.length > 0
            ? "The model kept calling tools after its budget was used up."
            : "The model gave no answer.",
        );
      }
      return {
        text: res.text,
        thinking,
        citations: verifyCitations(res.text, (id) => session.seen(id)),
        stop: res.stop === "max-tokens" ? "max-tokens" : "end",
        usage: {
          turns: turn + 1,
          toolCalls,
          readChars: session.readChars,
          inputTokens,
          outputTokens,
          limit,
        },
        transcript: { model, system, tools, messages, steps },
        ...(contextLength === undefined ? {} : { contextLength }),
        ...(inputCut ? { inputCut } : {}),
      };
    }

    // Answer every call, in order, in one message.
    const results: AiToolResult[] = [];
    for (const [i, call] of calls.entries()) {
      check();
      let status: HarnessStep["status"];
      let content: string;
      let isError: boolean;
      const key = callKey(call.name, call.input);
      if (i >= b.maxCallsPerTurn) {
        status = "not-run";
        content = `Not run: at most ${b.maxCallsPerTurn} tool calls per turn.`;
        isError = true;
      } else if (toolCalls >= b.maxToolCalls) {
        status = "not-run";
        content = "Not run: the tool call budget is used up.";
        isError = true;
      } else if (seenCalls.has(key)) {
        toolCalls++;
        status = "repeated";
        content = "Same call as before; its result is above. Use what you already have.";
        isError = true;
      } else {
        toolCalls++;
        seenCalls.add(key);
        const out = await session.run(call.name, call.input, signal);
        status = out.isError ? "error" : "ok";
        content = out.content;
        isError = out.isError;
      }
      results.push({ callId: call.id, content, isError });
      const step: HarnessStep = {
        turn,
        callId: call.id,
        name: call.name,
        input: call.input,
        status,
        resultChars: content.length,
      };
      steps.push(step);
      emit({ type: "tool", step });
    }
    check();

    if (limit === null) {
      if (toolCalls >= b.maxToolCalls) limit = "tool-calls";
      else if (session.readLeft === 0) limit = "read-chars";
      else if (inputTokens + outputTokens >= b.maxTotalTokens) limit = "tokens";
      else if (turn + 1 >= b.maxTurns - 1) limit = "turns";
    }
    // Told in the same message as the last results; the next turn has tools withheld.
    const notice =
      limit === null
        ? ""
        : `The budget for ${LIMIT_TEXT[limit]} is used up. Do not call tools again: answer now from what you have read, with citations.`;
    messages.push({ role: "user", content: notice, toolResults: results });
  }
}
