// Command: turn the open note into a code note (frontmatter `code`) or back. The frontmatter is rewritten with
// patchMetadata (every other byte kept); the open editor adopts the new metadata and switches its display.
import { t } from "../i18n";
import { registerCommand, registerMenuItems } from "../commands/registry";
import { NOTES_MENU } from "../notes/commands";
import { canWrite, patchMetadata, readNote, selectedEntry } from "../notes/store";
import { codeTogglePatch } from "./code-mode";
import { getActiveEditor } from "./commands";

/** Whether the selected note can be turned into a code note or back now. */
export const codeModeAvailable = () => {
  const e = selectedEntry();
  return canWrite() && e !== undefined && e.trashedAt === null && !e.readOnly;
};

/** Toggle code mode of the selected note; a pending IME composition is committed first. */
export async function toggleCodeMode(): Promise<void> {
  const e = selectedEntry();
  if (!e || !codeModeAvailable()) return;
  const ed = getActiveEditor();
  if (ed?.isComposing()) await ed.commitComposition();
  const rec = await readNote(e.id);
  if (!rec) return;
  await patchMetadata(e.id, codeTogglePatch(rec.text));
}

export function registerCodeModeCommands(): void {
  registerCommand({
    id: "note.code",
    title: () => t("cmd.note.code", "Code note"),
    description: () =>
      t(
        "cmd.note.code.desc",
        "Treat the whole note as source code: monospace, no Markdown, no labels or links",
      ),
    checked: () => getActiveEditor()?.isCodeMode() === true,
    run: toggleCodeMode,
    enabled: codeModeAvailable,
  });
  registerMenuItems(NOTES_MENU, ["-", "note.code"]);
}
