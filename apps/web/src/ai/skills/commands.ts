// The skills command exists only while AI is available (AI stays invisible until configured): with AI off nothing here is registered.
import { t } from "../../i18n";
import { registerCommand, registerMenuItems } from "../../commands/registry";
import { whenAiAvailable, type GateSource } from "../gate";
import { getActiveEditor } from "../../editor/commands";
import { getBindingStatus } from "../../editor/binding";
import { runBeamer, runFindLinks, runOrganize, runRestyle, runTitle } from "./run";
import { runChainSkill } from "./chain";
import { setSkillsDialogOpen } from "./ui";

/** The skill commands in menu order; the editor context menu offers the same ones. */
export const SKILL_COMMANDS = [
  "ai.organize",
  "ai.title",
  "ai.restyle",
  "ai.findLinks",
  "ai.beamer",
  "ai.draftCheck",
] as const;

const noteOpen = (): boolean => getActiveEditor() !== null && getBindingStatus().id !== null;

export function registerSkillCommands(source?: GateSource): () => void {
  return whenAiAvailable(
    () => [
      registerCommand({
        id: "ai.organize",
        title: () => t("cmd.ai.organize", "Organize this note with AI"),
        enabled: noteOpen,
        run: runOrganize,
      }),
      registerCommand({
        id: "ai.title",
        title: () => t("cmd.ai.title", "Suggest a title with AI"),
        enabled: noteOpen,
        run: () => void runTitle(),
      }),
      registerCommand({
        id: "ai.restyle",
        title: () => t("cmd.ai.restyle", "Restyle the selection with AI"),
        enabled: noteOpen,
        run: runRestyle,
      }),
      registerCommand({
        id: "ai.findLinks",
        title: () => t("cmd.ai.findLinks", "Find links to other notes with AI"),
        enabled: noteOpen,
        run: runFindLinks,
      }),
      registerCommand({
        id: "ai.beamer",
        title: () => t("cmd.ai.beamer", "Prepare this note for Beamer slides with AI"),
        enabled: noteOpen,
        run: runBeamer,
      }),
      registerCommand({
        id: "ai.draftCheck",
        title: () => t("cmd.ai.draftCheck", "Polish and check the selection with AI"),
        enabled: noteOpen,
        run: () => void runChainSkill("draft-check"),
      }),
      registerMenuItems("ai", ["-", ...SKILL_COMMANDS, "ai.skills"]),
      registerCommand({
        id: "ai.skills",
        title: () => t("cmd.ai.skills", "AI skills..."),
        run: () => setSkillsDialogOpen(true),
      }),
      () => setSkillsDialogOpen(false),
    ],
    source,
  );
}
