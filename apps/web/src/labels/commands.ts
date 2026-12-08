// Label commands: insert slot 1..9, resolve/unresolve at the caret, and the definitions dialog. The insert chords
// are handled inside the editor (editor/typing-keys.ts, capture phase, IME-safe), so they are displayOnly here.
import { t } from "../i18n";
import { registerCommand, registerMenu, registerMenuItems } from "../commands/registry";
import { getActiveEditor } from "../editor/commands";
import { RESOLVE_SHORTCUT } from "../editor/keys";
import { MAX_SLOTS, slotLabel } from "./defs";
import { editorLabelNames, runLabelInsert, runLabelToggle, runMakeLabel } from "./run";
import { bracketAtCaret } from "./promote";
import { setLabelsDialogOpen } from "./ui";
import { getLabelDefs, startLabels, subscribeLabels } from "./store";
import { setSearchLabelNames } from "../notes/store";

export const LABELS_MENU = "labels";

/** An editor whose note can hold labels (a code note has none, FORMAT.md section 6). */
const labelEditor = (): boolean => {
  const ed = getActiveEditor();
  return !!ed && !ed.isCodeMode();
};

export function registerLabelCommands(): void {
  registerMenu({ id: LABELS_MENU, title: () => t("menu.labels", "Labels"), order: 26 });
  const ids: string[] = [];
  for (let slot = 1; slot <= MAX_SLOTS; slot++) {
    const id = `label.insert.${slot}`;
    ids.push(id);
    registerCommand({
      id,
      title: () => {
        const d = slotLabel(getLabelDefs(), slot);
        return d
          ? t("cmd.label.insert", "Insert label {name}", { name: `[${d.name}]` })
          : t("cmd.label.insertSlot", "Insert label {n} (not defined)", { n: slot });
      },
      shortcut: `Mod+Shift+${slot}`,
      noForward: true, // a plugin frame may not trigger this shortcut
      displayOnly: true,
      enabled: () => labelEditor() && !!slotLabel(getLabelDefs(), slot),
      run: () => {
        const ed = getActiveEditor();
        return ed ? runLabelInsert(ed, slot) : undefined;
      },
    });
  }
  registerCommand({
    id: "label.toggleResolved",
    title: () => t("cmd.label.toggleResolved", "Resolve or reopen label at cursor"),
    shortcut: RESOLVE_SHORTCUT,
    noForward: true, // a plugin frame may not trigger this shortcut
    displayOnly: true,
    enabled: labelEditor,
    run: () => {
      const ed = getActiveEditor();
      return ed ? runLabelToggle(ed) : undefined;
    },
  });
  /** The undefined bracket text at the caret in the active editor, if any. */
  const bracketHere = () => {
    const ed = getActiveEditor();
    if (!ed || ed.isCodeMode() || ed.isReadOnly()) return null;
    return bracketAtCaret(ed.getLineView(), ed.getSelection(), editorLabelNames(ed));
  };
  registerCommand({
    id: "label.make",
    title: () => {
      const b = bracketHere();
      return b
        ? t("cmd.label.make", 'Make "{name}" a label', { name: b.name })
        : t("cmd.label.makeNone", "Make bracket text at cursor a label");
    },
    enabled: () => bracketHere() !== null,
    run: () => {
      const ed = getActiveEditor();
      return ed ? void runMakeLabel(ed) : undefined;
    },
  });
  registerCommand({
    id: "label.makeLocal",
    title: () => {
      const b = bracketHere();
      return b
        ? t("cmd.label.makeLocal", 'Make "{name}" a label in this note only', { name: b.name })
        : t("cmd.label.makeLocalNone", "Make bracket text at cursor a label in this note only");
    },
    enabled: () => bracketHere() !== null,
    run: () => {
      const ed = getActiveEditor();
      return ed ? void runMakeLabel(ed, "note") : undefined;
    },
  });
  registerCommand({
    id: "label.manage",
    title: () => t("cmd.label.manage", "Edit label definitions..."),
    run: () => setLabelsDialogOpen(true),
  });
  registerMenuItems(LABELS_MENU, [
    "label.toggleResolved",
    "label.make",
    "label.makeLocal",
    "-",
    ...ids,
    "-",
    "label.manage",
  ]);

  // Definitions come from the vault (or settings); keep the active editor's chips in step with them.
  startLabels();
  setSearchLabelNames(getLabelDefs().map((l) => l.name));
  let last = JSON.stringify(getLabelDefs());
  subscribeLabels(() => {
    setSearchLabelNames(getLabelDefs().map((l) => l.name));
    const next = JSON.stringify(getLabelDefs());
    if (next === last) return;
    last = next;
    getActiveEditor()?.setLabelDefs(getLabelDefs());
  });
}
