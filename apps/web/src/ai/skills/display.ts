// The name a skill is shown under. Built-in skills ship in English; their names go through the UI language, while a
// skill the user edited or made keeps exactly the name they gave it.
import { t } from "../../i18n";
import type { SkillEntry } from "@postapad/core";

export function skillLabel(e: Pick<SkillEntry, "skill" | "source">): string {
  if (e.source !== "builtin") return e.skill.name;
  switch (e.skill.id) {
    case "organize":
      return t("ai.skill.organize.name", "Organize notes");
    case "restyle":
      return t("ai.skill.restyle.name", "Restyle Markdown");
    case "find-links":
      return t("ai.skill.find-links.name", "Find links");
    case "beamer-assist":
      return t("ai.skill.beamer-assist.name", "Beamer slides assistant");
    case "title":
      return t("ai.skill.title.name", "Title");
    case "draft-check":
      return t("ai.skill.draft-check.name", "Polish and check");
    case "draft-check-review":
      return t("ai.skill.draft-check-review.name", "Check the polished text");
    case "kanban":
      return t("ai.skill.kanban.name", "Kanban from this note");
    case "find-dates":
      return t("ai.skill.find-dates.name", "Find dates");
    case "review-to-tasks":
      return t("ai.skill.review-to-tasks.name", "Review to tasks");
    default:
      return e.skill.name;
  }
}
