// Link commands: "Link to note" (toolbar button, Insert menu, command palette, Alt+K / Cmd+Shift+K in the editor)
// and "Quote selection in a new note". The chord is handled inside the editor (editor/typing-keys.ts, IME-safe), so
// it is displayOnly here.
import { t } from "../i18n";
import { registerCommand, registerMenu, registerMenuItems } from "../commands/registry";
import { getActiveEditor } from "../editor/commands";
import { linkShortcut } from "../editor/keys";
import { isMac } from "../commands/platform";
import { canWrite, selectedId } from "../notes";
import { NOTES_MENU } from "../notes/commands";
import { hasRename, watchRenames } from "../notes/link-texts";
import { installLinkTextOffer, requestLinkTextUpdate } from "../notes/link-texts-ui";
import { hasTitleLink, runConvertTitleLinks } from "../editor/links/convert-links";
import {
  canLink,
  canToggleEmbed,
  quotableSelection,
  runInsertLink,
  runQuoteSelection,
  runToggleEmbed,
} from "../editor/links/app-links";

export const INSERT_MENU = "insert";
export const LINK_INSERT = "link.insert";
export const LINK_QUOTE = "link.quote";
export const LINK_EMBED = "link.embed";
export const LINK_TOGGLE_EMBED = "link.toggleEmbed";
export const LINK_CONVERT = "link.convertTitle";
export const LINK_CONVERT_ALL = "link.convertTitleAll";
export const LINK_UPDATE_TEXTS = "note.updateLinkTexts";
/** Shown in the menu, the shortcut help and the toolbar tooltip (Alt+K; Cmd+Shift+K on a Mac). */
export const linkShortcutSpec = (): string => linkShortcut(isMac());

export function registerLinkCommands(): void {
  registerMenu({ id: INSERT_MENU, title: () => t("menu.insert", "Insert"), order: 27 });
  registerCommand({
    id: LINK_INSERT,
    title: () => t("cmd.link.insert", "Link to note"),
    shortcut: linkShortcutSpec(),
    noForward: true, // a plugin frame may not trigger this shortcut
    displayOnly: true,
    enabled: () => canLink(getActiveEditor()),
    run: () => {
      const ed = getActiveEditor();
      return ed ? runInsertLink(ed) : undefined;
    },
  });
  registerCommand({
    id: LINK_EMBED,
    title: () => t("cmd.link.embed", "Embed note (show inline)…"),
    enabled: () => canLink(getActiveEditor()),
    run: () => {
      const ed = getActiveEditor();
      return ed ? runInsertLink(ed, true) : undefined;
    },
  });
  registerCommand({
    id: LINK_TOGGLE_EMBED,
    title: () => t("cmd.link.toggleEmbed", "Toggle link / embed (show inline)"),
    enabled: () => canToggleEmbed(getActiveEditor()),
    run: () => {
      const ed = getActiveEditor();
      return ed ? runToggleEmbed(ed) : undefined;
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
  registerCommand({
    id: LINK_CONVERT,
    title: () => t("cmd.link.convert", "Convert title link to ID link"),
    enabled: () => hasTitleLink(getActiveEditor(), true),
    run: () => {
      const ed = getActiveEditor();
      return ed ? runConvertTitleLinks(ed, false) : undefined;
    },
  });
  registerCommand({
    id: LINK_CONVERT_ALL,
    title: () => t("cmd.link.convertAll", "Convert all title links in this note to ID links"),
    enabled: () => hasTitleLink(getActiveEditor(), false),
    run: () => {
      const ed = getActiveEditor();
      return ed ? runConvertTitleLinks(ed, true) : undefined;
    },
  });
  registerCommand({
    id: LINK_UPDATE_TEXTS,
    title: () => t("cmd.note.updateLinkTexts", "Update link texts"),
    enabled: () => {
      const id = selectedId();
      return canWrite() && id !== null && hasRename(id);
    },
    run: () => {
      const id = selectedId();
      return id ? requestLinkTextUpdate(id) : undefined;
    },
  });
  registerMenuItems(INSERT_MENU, [
    LINK_INSERT,
    LINK_EMBED,
    LINK_TOGGLE_EMBED,
    LINK_QUOTE,
    "-",
    LINK_CONVERT,
    LINK_CONVERT_ALL,
  ]);
  registerMenuItems(NOTES_MENU, ["-", LINK_UPDATE_TEXTS]);
  installLinkTextOffer();
  watchRenames();
}
