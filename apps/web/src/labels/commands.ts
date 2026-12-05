// Label commands: insert slot 1..9, resolve/unresolve at the caret, and the definitions dialog. The insert chords
// are handled inside the editor (editor/typing-keys.ts, capture phase, IME-safe), so they are displayOnly here.
import { t } from "../i18n";
import { registerCommand, registerMenu, registerMenuItems } from "../commands/registry";
import { getActiveEditor } from "../editor/commands";
import { getSettings, subscribeSettings } from "../settings";
import { MAX_SLOTS, slotLabel } from "./defs";
import { runLabelInsert, runLabelToggle } from "./run";
import { setLabelsDialogOpen } from "./ui";

export const LABELS_MENU = "labels";

export function registerLabelCommands(): void {
  registerMenu({ id: LABELS_MENU, title: () => t("menu.labels", "Labels"), order: 26 });
  const ids: string[] = [];
  for (let slot = 1; slot <= MAX_SLOTS; slot++) {
    const id = `label.insert.${slot}`;
    ids.push(id);
    registerCommand({
      id,
      title: () => {
        const d = slotLabel(getSettings().labels, slot);
        return d
          ? t("cmd.label.insert", "Insert label {name}", { name: `[${d.name}]` })
          : t("cmd.label.insertSlot", "Insert label {n} (not defined)", { n: slot });
      },
      shortcut: `Mod+Shift+${slot}`,
      displayOnly: true,
      enabled: () => !!getActiveEditor() && !!slotLabel(getSettings().labels, slot),
      run: () => {
        const ed = getActiveEditor();
        return ed ? runLabelInsert(ed, slot) : undefined;
      },
    });
  }
  registerCommand({
    id: "label.toggleResolved",
    title: () => t("cmd.label.toggleResolved", "Resolve or reopen label at cursor"),
    enabled: () => !!getActiveEditor(),
    run: () => {
      const ed = getActiveEditor();
      return ed ? runLabelToggle(ed) : undefined;
    },
  });
  registerCommand({
    id: "label.manage",
    title: () => t("cmd.label.manage", "Edit label definitions..."),
    run: () => setLabelsDialogOpen(true),
  });
  registerMenuItems(LABELS_MENU, ["label.toggleResolved", "-", ...ids, "-", "label.manage"]);

  // Keep the active editor's chips in step with the stored definitions.
  let last = JSON.stringify(getSettings().labels);
  subscribeSettings((s) => {
    const next = JSON.stringify(s.labels);
    if (next === last) return;
    last = next;
    getActiveEditor()?.setLabelDefs(s.labels);
  });
}
