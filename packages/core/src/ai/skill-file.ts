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
// Built-in skills ship in code; a file with the same id overrides the built-in. Pure parse/serialize/fill.
import { splitLines } from "../format/lines";
import { splitNoteSource } from "../format/parse";
import { formatYamlString, parseYamlDocument, resolveScalar } from "../format/yaml";
import {
  AI_SKILL_INPUTS,
  AI_SKILL_OUTPUTS,
  type AiSkillDef,
  type AiSkillInput,
  type AiSkillOutput,
} from "./types";
import { isAiId } from "./config";

export const SKILL_FORMAT_VERSION = 1;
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
  for (const e of doc.entries) {
    const v = resolveScalar(e.value);
    if (!v || v.type === "null") continue;
    if (v.type === "str" || v.type === "bool" || v.type === "int") fields.set(e.key, v.value);
  }
  const version = fields.get("postapad-skill");
  if (version !== SKILL_FORMAT_VERSION) return { ok: false, error: "unsupported version" };
  const id = fields.get("id");
  if (!isAiId(id)) return { ok: false, error: "bad id" };
  const name = fields.get("name");
  if (typeof name !== "string" || name.trim() === "") return { ok: false, error: "missing name" };
  const input = fields.get("input");
  const output = fields.get("output");
  if (!oneOf<AiSkillInput>(AI_SKILL_INPUTS, input)) return { ok: false, error: "bad input" };
  if (!oneOf<AiSkillOutput>(AI_SKILL_OUTPUTS, output)) return { ok: false, error: "bad output" };
  const description = fields.get("description");
  const known = new Set([
    "postapad-skill",
    "id",
    "name",
    "description",
    "input",
    "output",
    "explore",
  ]);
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
      prompt,
    },
  };
}

/** Writes a skill file that `parseSkillFile` reads back to the same definition. LF line endings. */
export function serializeSkillFile(s: AiSkillDef): string {
  const lines = [
    "---",
    `postapad-skill: ${String(SKILL_FORMAT_VERSION)}`,
    `id: ${s.id}`,
    `name: ${formatYamlString(s.name)}`,
    `description: ${formatYamlString(s.description)}`,
    `input: ${s.input}`,
    `output: ${s.output}`,
    `explore: ${String(s.explore)}`,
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
