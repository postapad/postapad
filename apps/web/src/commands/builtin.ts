// Built-in commands and menus for the app shell. Features register their own commands where they live.
import { sidebarToggleElsewhere } from "../windows/sidebar-mode";
import { t } from "../i18n";
import { getSettings, setSettings, uiScaleAvailable } from "../settings";
import { resetZoomIfBoardFocused } from "../board/store";
import { stepScale } from "./keymap";
import { getCommand, registerCommand, registerMenu, registerMenuItems } from "./registry";
import { showToast } from "../shell/toast";
import { reloadApp } from "../windows/save-all";
import { isSettingsDialogOpen } from "../settings/ui";
import { isPaletteMounted, openPalette, setShortcutsOpen } from "./ui";
import { expandMain, isDetached } from "../windows/detach";

export const MENU = { file: "file", edit: "edit", view: "view", help: "help" } as const;

export function registerBuiltinCommands(): void {
  registerMenu({ id: MENU.file, title: () => t("menu.file", "File"), order: 10 });
  registerMenu({ id: MENU.edit, title: () => t("menu.edit", "Edit"), order: 20 });
  registerMenu({ id: MENU.view, title: () => t("menu.view", "View"), order: 30 });
  registerMenu({ id: MENU.help, title: () => t("menu.help", "Help"), order: 90 });

  // Undo/redo are placeholders until the editor lands. Note commands live in ../notes/commands.
  registerCommand({
    id: "edit.undo",
    title: () => t("cmd.edit.undo", "Undo"),
    shortcut: "Mod+Z",
    noForward: true, // a plugin frame may not trigger this shortcut
    displayOnly: true,
    run: () => undefined,
    enabled: () => false,
  });
  registerCommand({
    id: "edit.redo",
    title: () => t("cmd.edit.redo", "Redo"),
    shortcut: "Mod+Shift+Z",
    noForward: true, // a plugin frame may not trigger this shortcut
    displayOnly: true,
    run: () => undefined,
    enabled: () => false,
  });

  registerCommand({
    id: "view.commandPalette",
    title: () => t("cmd.view.commandPalette", "Command palette"),
    // Mod+K stays the palette outside the editor; inside it Mod+K inserts a link (editor/keys.ts).
    shortcut: ["Mod+Shift+P", "Mod+K"],
    run: () => openPalette("commands"), // the list opens with ">" typed, as quick open does for a ">" prefix
  });
  // Quick open and the window finder live in the main window's palette; other windows leave their keys alone.
  registerCommand({
    id: "view.quickOpen",
    title: () => t("cmd.view.quickOpen", "Go to note…"),
    description: () => t("cmd.view.quickOpen.hint", "Find a note by title; type > for commands"),
    shortcut: "Mod+Shift+F",
    capture: true, // also from the editor and dialogs
    fallThroughWhenDisabled: true,
    enabled: isPaletteMounted,
    run: () => openPalette("notes"),
  });
  // A window without Print (the sidebar and group windows, the demo) swallows Ctrl/Cmd+P, so the browser never prints the whole
  // app there. The main window and note windows have Print on that chord.
  registerCommand({
    id: "view.printAbsorb",
    title: () => t("cmd.file.print", "Print…"),
    shortcut: "Mod+P",
    capture: true,
    keyOnly: true, // a "Print…" row that does nothing must not show up in the palette
    fallThroughWhenDisabled: true,
    enabled: () => getCommand("file.print") === undefined,
    run: () => undefined,
  });
  registerCommand({
    id: "view.windowList",
    title: () => t("cmd.view.windowList", "Go to window…"),
    description: () =>
      t("cmd.view.windowList.hint", "List the open windows and bring one to the front"),
    shortcut: "Mod+Alt+P",
    capture: true,
    fallThroughWhenDisabled: true,
    enabled: isPaletteMounted,
    run: () => openPalette("windows"),
  });
  registerCommand({
    id: "view.toggleSidebar",
    title: () => t("cmd.view.toggleSidebar", "Show sidebar"),
    shortcut: "Mod+\\",
    checked: () => getSettings().sidebarVisible,
    run: () => {
      // The sidebar is in its own window: the toggle brings that window forward.
      if (sidebarToggleElsewhere()) return;
      // Only the sidebar is left (the note moved into its own window): the toggle brings the rest back instead.
      if (isDetached()) {
        expandMain();
        if (!getSettings().sidebarVisible) void setSettings({ sidebarVisible: true });
        return;
      }
      void setSettings({ sidebarVisible: !getSettings().sidebarVisible });
    },
  });
  const zoom = (dir: 1 | -1) => () =>
    void setSettings({ uiScale: stepScale(getSettings().uiScale, dir) });
  registerCommand({
    id: "view.zoomIn",
    title: () => t("cmd.view.zoomIn", "Zoom in"),
    shortcut: "Mod+=",
    capture: true,
    enabled: uiScaleAvailable,
    run: zoom(1),
  });
  registerCommand({
    id: "view.zoomOut",
    title: () => t("cmd.view.zoomOut", "Zoom out"),
    shortcut: "Mod+-",
    capture: true,
    enabled: uiScaleAvailable,
    run: zoom(-1),
  });
  registerCommand({
    id: "view.zoomReset",
    title: () => t("cmd.view.zoomReset", "Reset zoom"),
    shortcut: "Mod+0",
    capture: true,
    enabled: uiScaleAvailable,
    run: () => {
      if (!resetZoomIfBoardFocused()) void setSettings({ uiScale: 1 });
    },
  });

  registerCommand({
    id: "help.shortcuts",
    title: () => t("cmd.help.shortcuts", "Keyboard shortcuts"),
    shortcut: ["?", "Mod+/"],
    run: () => setShortcutsOpen(true),
  });

  registerCommand({
    id: "app.reload",
    title: () => t("cmd.app.reload", "Reload app"),
    run: () =>
      void reloadApp(isSettingsDialogOpen() ? "settings-ai" : undefined).catch(() =>
        showToast(t("app.reload.failed", "A save failed, so the app was not reloaded.")),
      ),
  });

  registerMenuItems(MENU.edit, ["edit.undo", "edit.redo"]);
  registerMenuItems(MENU.view, [
    "view.quickOpen",
    "view.commandPalette",
    "view.windowList",
    "-",
    "view.toggleSidebar",
    "-",
    "view.zoomIn",
    "view.zoomOut",
    "view.zoomReset",
    "-",
    "app.reload",
  ]);
  registerMenuItems(MENU.help, ["help.shortcuts"]);
}
