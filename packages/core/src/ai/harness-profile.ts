// The prompt side of a model's harness: the built-in `full` and `compact` texts and how the three layers of a system
// prompt are put together: the task (skill prompt), the fixed rules in the model's style, then the model's own
// instructions (last, so a small model sees them closest to the input). Settings: `harness-settings.ts`. Pure.
import { CHAT_SYSTEM_PROMPT, CHAT_SYSTEM_PROMPT_COMPACT } from "./chat";
import type { ResolvedHarness, ResolvedHarnessStyle } from "./harness-settings";
import { fillTemplate } from "./skill-file";
import {
  BEAMER_FORMAT,
  BEAMER_FORMAT_COMPACT,
  FIND_LINKS_FORMAT,
  FIND_LINKS_FORMAT_COMPACT,
  ORGANIZE_FORMAT,
  ORGANIZE_FORMAT_COMPACT,
  RESTYLE_FORMAT,
  RESTYLE_FORMAT_COMPACT,
} from "./skill-run";
import { TITLE_FORMAT, TITLE_FORMAT_COMPACT } from "./title-skill";
import type { AiSystemLayers } from "./types";

// ---------------------------------------------------------------------------------------------------------------
// Prompt styles

export type SkillFormatId = "organize" | "restyle" | "find-links" | "beamer-assist" | "title";

const FORMATS: Record<SkillFormatId, Record<ResolvedHarnessStyle, string>> = {
  organize: { full: ORGANIZE_FORMAT, compact: ORGANIZE_FORMAT_COMPACT },
  restyle: { full: RESTYLE_FORMAT, compact: RESTYLE_FORMAT_COMPACT },
  "find-links": { full: FIND_LINKS_FORMAT, compact: FIND_LINKS_FORMAT_COMPACT },
  "beamer-assist": { full: BEAMER_FORMAT, compact: BEAMER_FORMAT_COMPACT },
  title: { full: TITLE_FORMAT, compact: TITLE_FORMAT_COMPACT },
};

/** The fixed answer-format text of a built-in skill in `style`. */
export const skillFormat = (id: SkillFormatId, style: ResolvedHarnessStyle): string =>
  FORMATS[id][style];

/** The chat's base prompt in `style`. */
export const chatSystemPrompt = (style: ResolvedHarnessStyle): string =>
  style === "compact" ? CHAT_SYSTEM_PROMPT_COMPACT : CHAT_SYSTEM_PROMPT;

const OVERLAY_HEADING = "Instructions for this model:";

/** The model's own instructions as the last layer of a system prompt ("" when there are none). */
export const overlaySection = (instructions: string): string =>
  instructions.trim() === "" ? "" : `${OVERLAY_HEADING}\n${instructions.trim()}`;

export interface ComposedSystem {
  /** The whole system prompt: task, rules, then the model's instructions. */
  system: string;
  /** Task and rules only: what an exploring run adds its tool rules to before the model's instructions. */
  base: string;
  /** The model's instructions section ("" when none). */
  overlay: string;
  layers: AiSystemLayers;
}

/** Puts the three layers together. `task` and `rules` are used as given; empty parts are left out. */
export function composeSystem(
  task: string,
  rules: string,
  instructions: string,
  style: ResolvedHarnessStyle,
): ComposedSystem {
  const base = [task.trim(), rules.trim()].filter((s) => s !== "").join("\n\n");
  const overlay = overlaySection(instructions);
  return {
    system: [base, overlay].filter((s) => s !== "").join("\n\n"),
    base,
    overlay,
    layers: { task: task.trim().length, rules: rules.trim().length, model: overlay.length, style },
  };
}

/** The system prompt of a built-in skill run: its prompt with `{language}` filled, its format, the model's text. */
export function composeSkillSystem(
  prompt: string,
  language: string,
  skill: SkillFormatId,
  h: Pick<ResolvedHarness, "style" | "instructions">,
): ComposedSystem {
  return composeSystem(
    fillTemplate(prompt, { language }),
    skillFormat(skill, h.style),
    h.instructions,
    h.style,
  );
}
