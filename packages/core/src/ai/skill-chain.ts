// Skill chains: a skill with `then: [...]` runs further skills on its output, in order (draft, then check, then
// translate). Declarative only: a chain is skill files plus this fixed procedure; no code from a file ever runs.
// Limits: at most `MAX_CHAIN_STAGES` stages in all (the skill itself counts as stage 1); a `check` stage can stop the
// chain or, with `retry: 1`, send the stage before it back once. Pure: the caller runs one stage as one queued job.
import { composeSystem, type ComposedSystem } from "./harness-profile";
import type { ResolvedHarness } from "./harness-settings";
import { fillTemplate } from "./skill-file";
import { extractJson, SkillAnswerError } from "./skill-run";
import type { AiChainIssue, AiSkillDef } from "./types";

export const MAX_CHAIN_STAGES = 3;

export type ChainProblem =
  | { kind: "unknown"; id: string }
  | { kind: "cycle"; id: string }
  | { kind: "too-many"; count: number }
  | /** A stage after the first does not read `previous`, or the first one does. */ {
      kind: "input";
      id: string;
    }
  | /** A stage names a `then` list of its own (only the skill you run decides the chain). */ {
      kind: "nested";
      id: string;
    }
  | /** The skill you run is a check (a check judges a draft; it cannot start a chain). */ {
      kind: "head-check";
    }
  | /** The first stage must be a transform and a chain's output must be a text edit or a note. */ {
      kind: "output";
    };

type Lookup = (id: string) => AiSkillDef | undefined;

/** Why the chain started by `head` cannot run, or null when it can (also null for a skill without `then`). */
export function chainProblem(get: Lookup, head: AiSkillDef): ChainProblem | null {
  if (head.then.length === 0)
    return head.input === "previous" ? { kind: "input", id: head.id } : null;
  if (head.input === "previous") return { kind: "input", id: head.id };
  if (head.role === "check") return { kind: "head-check" };
  if (head.output !== "edit" && head.output !== "note" && head.output !== "text")
    return { kind: "output" };
  // A cycle anywhere reachable through `then` (a skill that leads back to itself).
  const cyc = findCycle(get, head.id);
  if (cyc) return { kind: "cycle", id: cyc };
  if (head.then.length + 1 > MAX_CHAIN_STAGES)
    return { kind: "too-many", count: head.then.length + 1 };
  for (const id of head.then) {
    const s = get(id);
    if (!s) return { kind: "unknown", id };
    if (s.input !== "previous") return { kind: "input", id };
    if (s.then.length > 0) return { kind: "nested", id };
  }
  return null;
}

/** The id of a skill on a `then` cycle reachable from `start`, or null. Unknown ids are ignored here. */
function findCycle(get: Lookup, start: string): string | null {
  const state = new Map<string, 1 | 2>(); // 1 = on the path, 2 = done
  const visit = (id: string): string | null => {
    const s = state.get(id);
    if (s === 1) return id;
    if (s === 2) return null;
    state.set(id, 1);
    for (const next of get(id)?.then ?? []) {
      const hit = visit(next);
      if (hit) return hit;
    }
    state.set(id, 2);
    return null;
  };
  return visit(start);
}

/** The stages of a chain (the skill, then its `then` skills), or why it cannot run. */
export function resolveChain(
  get: Lookup,
  head: AiSkillDef,
): { ok: true; stages: AiSkillDef[] } | { ok: false; problem: ChainProblem } {
  const problem = chainProblem(get, head);
  if (problem) return { ok: false, problem };
  return { ok: true, stages: [head, ...head.then.map((id) => get(id)!)] };
}

/** Problems of every chain in `skills` (skills without `then` are left out). */
export function chainProblems(skills: readonly AiSkillDef[]): Map<string, ChainProblem> {
  const byId = new Map(skills.map((s) => [s.id, s]));
  const out = new Map<string, ChainProblem>();
  for (const s of skills) {
    if (s.then.length === 0) continue;
    const p = chainProblem((id) => byId.get(id), s);
    if (p) out.set(s.id, p);
  }
  return out;
}

// ---------------------------------------------------------------------------------------------------------------
// What a stage is asked and what a check answers

export const CHECK_FORMAT = [
  "Answer with one JSON object and nothing else:",
  '{"ok": true or false, "issues": [{"quote": "exact words from the text", "problem": "what is wrong, in one sentence"}]}',
  'Use {"ok": true, "issues": []} when the text is fine. Judge the text only; do not rewrite it.',
].join("\n");

export const CHECK_FORMAT_COMPACT = [
  "Reply with JSON only, like this:",
  '{"ok": false, "issues": [{"quote": "words from the text", "problem": "one short sentence"}]}',
  'Text is fine: {"ok": true, "issues": []}. Do not rewrite the text.',
].join("\n");

export const STAGE_FORMAT =
  "Return only the resulting text, with no commentary and no surrounding code fence.";
export const STAGE_FORMAT_COMPACT =
  "Reply with only the resulting text. No comments, no code fence.";

/** The system message of one chain stage: its prompt (`{language}`, `{original}` filled), the fixed rules, the model's text. */
export function composeStageSystem(
  stage: Pick<AiSkillDef, "prompt" | "role">,
  language: string,
  original: string,
  h: Pick<ResolvedHarness, "style" | "instructions">,
): ComposedSystem {
  const rules =
    stage.role === "check"
      ? h.style === "compact"
        ? CHECK_FORMAT_COMPACT
        : CHECK_FORMAT
      : h.style === "compact"
        ? STAGE_FORMAT_COMPACT
        : STAGE_FORMAT;
  return composeSystem(
    fillTemplate(stage.prompt, { language, original }),
    rules,
    h.instructions,
    h.style,
  );
}

const MAX_ISSUES = 10;
const clip = (v: unknown, n: number): string => (typeof v === "string" ? v.trim().slice(0, n) : "");

/** A check's answer. Throws `SkillAnswerError` when it is not `{ok: boolean, issues: [...]}`. */
export function parseCheckAnswer(text: string): { ok: boolean; issues: AiChainIssue[] } {
  const o = extractJson(text) as Record<string, unknown>;
  if (typeof o.ok !== "boolean") throw new SkillAnswerError("The check did not say ok or not.");
  const raw = o.issues ?? [];
  if (!Array.isArray(raw)) throw new SkillAnswerError("The issues are invalid.");
  const issues: AiChainIssue[] = [];
  for (const it of raw as unknown[]) {
    if (typeof it !== "object" || it === null) throw new SkillAnswerError("An issue is invalid.");
    const r = it as Record<string, unknown>;
    const problem = clip(r.problem, 400);
    if (problem === "") continue;
    issues.push({ quote: clip(r.quote, 300), problem });
  }
  return { ok: o.ok, issues: issues.slice(0, MAX_ISSUES) };
}

/** The issues as lines for the stage that is sent back. */
export function issuesNote(issues: readonly AiChainIssue[]): string {
  const lines = issues.map((i) =>
    i.quote === "" ? `- ${i.problem}` : `- "${i.quote}": ${i.problem}`,
  );
  return `A check of your previous answer found these problems. Fix them and answer again:\n${lines.join("\n")}`;
}

// ---------------------------------------------------------------------------------------------------------------
// The procedure

export type StageOutcome =
  | { ok: true; text: string }
  | { ok: false; reason: "cancelled" }
  | { ok: false; reason: "error"; message: string };

/** One run of one stage. `previous` is the text it works on (the original input for stage 0). */
export interface StageRun {
  /** Index in the chain. */
  stage: number;
  skill: AiSkillDef;
  previous: string;
  /** Set when the stage runs again after a check found issues. */
  issues: readonly AiChainIssue[] | null;
  /** On a run after a check: what the stage answered the first time (the text the issues are about). */
  draft?: string;
  /** 0 for the first run of the stage, 1 for the run after a check. */
  attempt: number;
}

export type ChainEnd =
  | { kind: "done"; text: string }
  /** A check found issues and the chain stopped; `text` is the draft that was checked. */
  | { kind: "stopped"; stage: number; issues: AiChainIssue[]; text: string }
  | { kind: "cancelled" }
  | { kind: "error"; stage: number; message: string };

/**
 * Runs the stages one after the other: `run` is awaited before the next stage starts. A transform stage's output is the
 * input of the next stage. A check stage passes its input on when it answers ok; when it finds issues the chain stops,
 * unless the check has `retry: 1` and the stage before it has not been sent back yet: that stage runs once more with
 * the issues, then the check runs again, and a second `ok: false` stops. The final text is the last transform output
 * (a trailing check does not change it).
 */
export async function runChain(
  stages: readonly AiSkillDef[],
  input: string,
  run: (r: StageRun) => Promise<StageOutcome>,
): Promise<ChainEnd> {
  let text = input;
  // The input each stage was given, to run a stage again from the same input.
  const inputs: string[] = [];
  const outputs: string[] = [];
  for (let i = 0; i < stages.length; i++) {
    const skill = stages[i]!;
    inputs[i] = text;
    let out = await run({ stage: i, skill, previous: text, issues: null, attempt: 0 });
    if (!out.ok)
      return out.reason === "cancelled"
        ? { kind: "cancelled" }
        : { kind: "error", stage: i, message: out.message };
    if (skill.role !== "check") {
      outputs[i] = out.text;
      text = out.text;
      continue;
    }
    let verdict = readVerdict(out.text);
    if (verdict === null)
      return { kind: "error", stage: i, message: "The check answer could not be read." };
    if (!verdict.ok && skill.retry > 0 && i > 0 && stages[i - 1]!.role !== "check") {
      const prev = stages[i - 1]!;
      const redo = await run({
        stage: i - 1,
        skill: prev,
        previous: inputs[i - 1]!,
        issues: verdict.issues,
        draft: outputs[i - 1] ?? "",
        attempt: 1,
      });
      if (!redo.ok)
        return redo.reason === "cancelled"
          ? { kind: "cancelled" }
          : { kind: "error", stage: i - 1, message: redo.message };
      outputs[i - 1] = redo.text;
      text = redo.text;
      inputs[i] = text;
      out = await run({ stage: i, skill, previous: text, issues: null, attempt: 1 });
      if (!out.ok)
        return out.reason === "cancelled"
          ? { kind: "cancelled" }
          : { kind: "error", stage: i, message: out.message };
      verdict = readVerdict(out.text);
      if (verdict === null)
        return { kind: "error", stage: i, message: "The check answer could not be read." };
    }
    if (!verdict.ok) return { kind: "stopped", stage: i, issues: verdict.issues, text };
  }
  return { kind: "done", text };
}

function readVerdict(text: string): { ok: boolean; issues: AiChainIssue[] } | null {
  try {
    return parseCheckAnswer(text);
  } catch {
    return null;
  }
}
