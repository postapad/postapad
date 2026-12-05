// Command: turn the open note into a code note (frontmatter `code`) or back. The frontmatter is rewritten with
// patchMetadata (every other byte kept); the open editor adopts the new metadata and switches its display.
import { t } from "../i18n";
import { registerCommand, registerMenuItems } from "../commands/registry";
import { NOTES_MENU } from "../notes/commands";
import { canWrite, patchMetadata, readNote, selectedEntry } from "../notes/store";
import { codeTogglePatch } from "./code-mode";
import { getActiveEditor } from "./commands";

const live = () => {
  const e = selectedEntry();
  return canWrite() && e !== undefined && e.trashedAt === null && !e.readOnly;
};

/** Toggle code mode of the selected note; a pending IME composition is committed first. */
export async function toggleCodeMode(): Promise<void> {
  const e = selectedEntry();
  if (!e || !live()) return;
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
    checked: () => getActiveEditor()?.isCodeMode() === true,
    run: toggleCodeMode,
    enabled: live,
  });
  registerMenuItems(NOTES_MENU, ["-", "note.code"]);
}
