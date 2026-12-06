// Commands that open the cross-note views (menu, palette).
import { t } from "../i18n";
import { MENU } from "../commands/builtin";
import { registerCommand, registerMenuItems } from "../commands/registry";
import { NOTES_MENU } from "../notes/commands";
import { selectedId } from "../notes/store";
import { openView } from "./store";
import { showSplit } from "./split/store";
import { registerDashboardCommands } from "./dashboard/keys";

export function registerViewCommands(): void {
  registerCommand({
    id: "view.dashboard",
    title: () => t("cmd.view.dashboard", "Show the notes dashboard"),
    run: () => openView("dashboard", { expanded: true }),
  });
  registerDashboardCommands();
  registerCommand({
    id: "view.labels",
    title: () => t("cmd.view.labels", "Show labels from all notes"),
    run: () => openView("labels"),
  });
  registerCommand({
    id: "view.checkboxes",
    title: () => t("cmd.view.checkboxes", "Show checkboxes from all notes"),
    run: () => openView("checkboxes"),
  });
  registerCommand({
    id: "view.calendar",
    title: () => t("cmd.view.calendar", "Show the calendar"),
    run: () => openView("calendar"),
  });
  registerCommand({
    id: "view.due",
    title: () => t("cmd.view.due", "Show what is due"),
    run: () => openView("due"),
  });
  registerCommand({
    id: "view.recent",
    title: () => t("cmd.view.recent", "Show recent changes"),
    run: () => openView("recent"),
  });
  registerCommand({
    id: "view.links",
    title: () =>
      t("cmd.view.links", "Show link maintenance (wanted notes, orphans, duplicate titles)"),
    run: () => openView("links"),
  });
  registerCommand({
    id: "view.graph",
    title: () => t("cmd.view.graph", "Show the network graph of notes"),
    run: () => openView("graph"),
  });
  registerCommand({
    id: "view.split",
    title: () => t("cmd.view.split", "Show this note split by heading"),
    run: () => {
      void showSplit(selectedId());
      openView("split");
    },
  });
  registerCommand({
    id: "view.attachments",
    title: () => t("cmd.view.attachments", "Show attached files"),
    run: () => openView("attachments"),
  });
  registerMenuItems(MENU.view, [
    "-",
    "view.dashboard",
    "view.attachments",
    "view.calendar",
    "view.due",
    "view.recent",
    "view.links",
  ]);
  registerMenuItems(NOTES_MENU, [
    "-",
    "view.dashboard",
    "view.labels",
    "view.checkboxes",
    "view.calendar",
    "view.due",
    "view.recent",
    "view.links",
    "view.graph",
    "view.split",
  ]);
}
