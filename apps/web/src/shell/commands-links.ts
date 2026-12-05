// Link commands: "Link to note" (toolbar button, Insert menu, command palette, Ctrl/Cmd+Shift+K inside the editor)
// and "Quote selection in a new note". The chord is handled inside the editor (editor/typing-keys.ts, IME-safe), so
// it is displayOnly here.
import { t } from "../i18n";
import { registerCommand, registerMenu, registerMenuItems } from "../commands/registry";
import { getActiveEditor } from "../editor/commands";
import {
  canLink,
  quotableSelection,
  runInsertLink,
  runQuoteSelection,
} from "../editor/links/app-links";

export const INSERT_MENU = "insert";
export const LINK_INSERT = "link.insert";
export const LINK_QUOTE = "link.quote";
/** Shown in the menu, the shortcut help and the toolbar tooltip. */
export const LINK_SHORTCUT = "Mod+Shift+K";

export function registerLinkCommands(): void {
  registerMenu({ id: INSERT_MENU, title: () => t("menu.insert", "Insert"), order: 27 });
  registerCommand({
    id: LINK_INSERT,
    title: () => t("cmd.link.insert", "Link to note"),
    shortcut: LINK_SHORTCUT,
    displayOnly: true,
    enabled: () => canLink(getActiveEditor()),
    run: () => {
      const ed = getActiveEditor();
      return ed ? runInsertLink(ed) : undefined;
    },
  });
  registerCommand({
    id: LINK_QUOTE,
    title: () => t("cmd.link.quote", "Quote selection in a new note"),
    enabled: () => {
      const ed = getActiveEditor();
      return canLink(ed) && quotableSelection(ed) !== "";
    },
    run: () => {
      const ed = getActiveEditor();
      return ed ? runQuoteSelection(ed) : undefined;
    },
  });
  registerMenuItems(INSERT_MENU, [LINK_INSERT, LINK_QUOTE]);
}
