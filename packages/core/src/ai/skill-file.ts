// Skill files: a Markdown file with a small frontmatter header and the prompt template as the body.
//
//   ---
//   postapad-skill: 1
//   id: restyle
//   name: Restyle Markdown
//   description: Rewrite pasted Markdown in my note style
//   input: selection
//   output: edit
//   explore: false
//   ---
//   You rewrite Markdown ... Answer in {language}.
//
// Format 2 adds the chain keys (all optional): `then: [check, translate]` (skills run after this one, each on the
// previous output), `role: check` (a stage that answers {ok, issues}), `retry: 1` (a check may send the stage before it
// back once) and `input: previous` (a stage that reads the previous output). A file that uses none of them is written
// as format 1. Chains are declarative: no code from a file ever runs. `web: true` (either format, written only when on)
// lets the skill search the web when web search is on in the settings.
//
// Built-in skills ship in code; a file with the same id overrides the built-in. Pure parse/serialize/fill.
import { splitLines } from "../format/lines";
import { splitNoteSource } from "../format/parse";
import { formatYamlString, parseYamlDocument, resolveScalar, type YamlNode } from "../format/yaml";
import {
  AI_SKILL_INPUTS,
  AI_SKILL_OUTPUTS,
  AI_SKILL_ROLES,
  type AiSkillDef,
  type AiSkillInput,
  type AiSkillOutput,
  type AiSkillRole,
} from "./types";
import { isAiId } from "./config";

export const SKILL_FORMAT_VERSION = 2;
/** The most skills a `then` list may name (the chain parser reads at most this many; `skill-chain.ts` limits the stages). */
export const MAX_THEN_IDS = 8;
export const SKILL_LIMITS = { name: 80, description: 300, prompt: 50_000 } as const;

export type SkillParseResult =
  { ok: true; skill: AiSkillDef; warnings: string[] } | { ok: false; error: string };

const oneOf = <T extends string>(list: readonly T[], v: unknown): v is T =>
  typeof v === "string" && (list as readonly string[]).includes(v);

/** Parses a skill file. Unknown header keys are ignored with a warning (a newer app may have written them). */
export function parseSkillFile(text: string): SkillParseResult {
  const src = splitNoteSource(text);
  if (!src.frontmatter) return { ok: false, error: "missing header" };
  const doc = parseYamlDocument(splitLines(src.frontmatter.yaml).map((l) => l.text));
  if (!doc.ok) return { ok: false, error: `header: ${doc.error}` };
  const fields = new Map<string, string | number | boolean>();
  const warnings: string[] = [];
  let thenRaw: string[] | null = null;
  for (const e of doc.entries) {
    if (e.key === "then") {
      const ids = readIdList(e.value);
      if (!ids) return { ok: false, error: "bad then" };
      thenRaw = ids;
      continue;
    }
    const v = resolveScalar(e.value);
    if (!v || v.type === "null") continue;
    if (v.type === "str" || v.type === "bool" || v.type === "int") fields.set(e.key, v.value);
  }
  const version = fields.get("postapad-skill");
  if (version !== 1 && version !== 2) return { ok: false, error: "unsupported version" };
  const id = fields.get("id");
  if (!isAiId(id)) return { ok: false, error: "bad id" };
  const name = fields.get("name");
  if (typeof name !== "string" || name.trim() === "") return { ok: false, error: "missing name" };
  const input = fields.get("input");
  const output = fields.get("output");
  if (!oneOf<AiSkillInput>(AI_SKILL_INPUTS, input) || (version === 1 && input === "previous"))
    return { ok: false, error: "bad input" };
  if (!oneOf<AiSkillOutput>(AI_SKILL_OUTPUTS, output)) return { ok: false, error: "bad output" };
  const description = fields.get("description");
  const roleRaw = fields.get("role");
  const retryRaw = fields.get("retry");
  if (roleRaw !== undefined && !oneOf<AiSkillRole>(AI_SKILL_ROLES, roleRaw))
    return { ok: false, error: "bad role" };
  if (retryRaw !== undefined && retryRaw !== 0 && retryRaw !== 1)
    return { ok: false, error: "bad retry" };
  const known = new Set([
    "postapad-skill",
    "id",
    "name",
    "description",
    "input",
    "output",
    "explore",
    "web",
    ...(version === 2 ? ["role", "retry"] : []),
  ]);
  if (version === 1 && thenRaw) warnings.push("unknown key: then");
  for (const k of fields.keys()) if (!known.has(k)) warnings.push(`unknown key: ${k}`);
  const prompt = src.body.replace(/^(\r\n|\r|\n)/, "");
  if (prompt.trim() === "") return { ok: false, error: "empty prompt" };
  if (prompt.length > SKILL_LIMITS.prompt) return { ok: false, error: "prompt too long" };
  return {
    ok: true,
    warnings,
    skill: {
      id,
      name: name.trim().slice(0, SKILL_LIMITS.name),
      description:
        typeof description === "string"
          ? description.trim().slice(0, SKILL_LIMITS.description)
          : "",
      input,
      output,
      explore: fields.get("explore") === true,
      ...(fields.get("web") === true ? { web: true } : {}),
      then: version === 2 ? (thenRaw ?? []) : [],
      role: version === 2 && roleRaw === "check" ? "check" : "transform",
      retry: version === 2 && retryRaw === 1 ? 1 : 0,
      prompt,
    },
  };
}

/** A list of skill ids written as `[a, b]`, a block list or a single id; null when anything in it is not an id. */
function readIdList(node: YamlNode): string[] | null {
  const items: readonly YamlNode[] =
    node.kind === "seq" ? node.items : node.kind === "scalar" ? [node] : [];
  const out: string[] = [];
  for (const it of items) {
    if (it.kind !== "scalar") return null;
    const v = resolveScalar(it);
    if (!v) return null;
    if (v.type === "null") continue;
    if (v.type !== "str" || !isAiId(v.value)) return null;
    out.push(v.value);
  }
  return out.length > MAX_THEN_IDS ? null : out;
}

/** True when the skill uses a key of format 2. */
export const usesChainKeys = (s: AiSkillDef): boolean =>
  s.then.length > 0 || s.role !== "transform" || s.retry > 0 || s.input === "previous";

/** Writes a skill file that `parseSkillFile` reads back to the same definition. LF line endings. */
export function serializeSkillFile(s: AiSkillDef): string {
  const lines = [
    "---",
    `postapad-skill: ${usesChainKeys(s) ? "2" : "1"}`,
    `id: ${s.id}`,
    `name: ${formatYamlString(s.name)}`,
    `description: ${formatYamlString(s.description)}`,
    `input: ${s.input}`,
    `output: ${s.output}`,
    `explore: ${String(s.explore)}`,
    ...(s.web === true ? ["web: true"] : []),
    ...(s.then.length > 0 ? [`then: [${s.then.join(", ")}]`] : []),
    ...(s.role !== "transform" ? [`role: ${s.role}`] : []),
    ...(s.retry > 0 ? [`retry: ${String(s.retry)}`] : []),
    "---",
    "",
  ];
  return lines.join("\n") + s.prompt;
}

/**
 * Fills `{name}` placeholders whose name is in `vars`; any other brace text is left as written, so prompts can
 * contain JSON or code examples.
 */
export function fillTemplate(template: string, vars: Readonly<Record<string, string>>): string {
  return template.replace(/\{([a-z][a-zA-Z0-9_]*)\}/g, (m, key: string) =>
    Object.hasOwn(vars, key) ? vars[key]! : m,
  );
}
