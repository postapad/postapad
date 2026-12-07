// The AI menu and its commands. They exist only while AI is available (AI stays invisible until configured): `whenAiAvailable` registers them
// when the gate opens and removes them when it closes, so with AI off there is no menu, no shortcut, and nothing in
// the "?" table. Shortcuts use Mod+Shift+letter (never Alt+Shift, which switches the keyboard layout on Windows), so Korean IME input
// and macOS Option do not break them.
import { isJobFinished, type AiPanelPosition } from "@postapad/core";
import { t } from "../../i18n";
import { registerCommand, registerMenu, registerMenuItems } from "../../commands/registry";
import { getSettings, setSettings } from "../../settings/store";
import { getChatController, startChatHost } from "../chat/host";
import { whenAiAvailable, type GateSource } from "../gate";
import { getAiJobs, startAiHost } from "./host";
import { registerSuggestionUi } from "../suggest/suggestions";
import { openAiParams } from "../params/state";
import { cancelAllJobs, clearFinishedJobs } from "./actions";
import { aiPanelWindowAvailable, closeAiPanelWindow, moveAiPanel } from "./detach";
import {
  closeAiDialog,
  isAiPanelShown,
  isAiPanelWindowOpen,
  openAiDialog,
  setAiPanelVisible,
  toggleAiPanel,
} from "./state";

export const AI_MENU = "ai";
export const AI_COMMANDS = [
  "ai.togglePanel",
  "ai.panelBottom",
  "ai.panelRight",
  "ai.panelWindow",
  "ai.ask",
  "ai.chat",
  "ai.chatNew",
  "ai.cancelAll",
  "ai.clearFinished",
  "ai.acceptSuggestion",
  "ai.rejectSuggestion",
  "ai.modelSettings",
] as const;

/** Where the user sees the panel now (a remembered window that is not open shows docked). */
function placeNow(): AiPanelPosition {
  const s = getSettings();
  if (s.aiPanelPosition === "window" && !isAiPanelWindowOpen()) return s.aiPanelDock;
  return s.aiPanelPosition;
}

/** Shows or hides the panel; a panel in its own window is hidden by closing that window. */
function togglePanel(): void {
  if (isAiPanelWindowOpen()) closeAiPanelWindow(false);
  else toggleAiPanel();
}

/** Starts the host and registers the AI commands while the gate is open. Returns the dispose function. */
export function registerAiCommands(source?: GateSource): () => void {
  const offHost = startAiHost(source);
  const offCommands = whenAiAvailable(() => {
    const offs = [
      startChatHost(),
      registerMenu({ id: AI_MENU, title: () => t("menu.ai", "AI"), order: 60 }),
      registerCommand({
        id: "ai.togglePanel",
        title: () => t("cmd.ai.togglePanel", "Show AI panel"),
        shortcut: "Mod+Shift+L",
        checked: isAiPanelShown,
        run: togglePanel,
      }),
      registerCommand({
        id: "ai.panelBottom",
        title: () => t("cmd.ai.panelBottom", "AI panel under the editor"),
        checked: () => placeNow() === "bottom",
        run: () => moveAiPanel("bottom"),
      }),
      registerCommand({
        id: "ai.panelRight",
        title: () => t("cmd.ai.panelRight", "AI panel in the right sidebar"),
        checked: () => placeNow() === "right",
        run: () => moveAiPanel("right"),
      }),
      registerCommand({
        id: "ai.panelWindow",
        title: () => t("cmd.ai.panelWindow", "AI panel in a separate window"),
        checked: () => placeNow() === "window",
        enabled: aiPanelWindowAvailable,
        run: () => moveAiPanel("window"), // synchronous: a window opens only straight from the click or key
      }),
      registerCommand({
        id: "ai.ask",
        title: () => t("cmd.ai.ask", "Ask AI..."),
        description: () =>
          t(
            "cmd.ai.ask.description",
            "Only the content you choose is sent to the provider you set up.",
          ),
        shortcut: "Mod+Shift+Y",
        run: () => {
          setAiPanelVisible(true);
          openAiDialog({ kind: "prompt" });
        },
      }),
      registerCommand({
        id: "ai.chat",
        title: () => t("cmd.ai.chat", "AI chat"),
        run: () => {
          setSettings({ aiPanelTab: "chat" });
          if (isAiPanelWindowOpen()) return;
          setAiPanelVisible(true);
        },
      }),
      registerCommand({
        id: "ai.chatNew",
        title: () => t("cmd.ai.chatNew", "New AI chat"),
        run: () => {
          setSettings({ aiPanelTab: "chat" });
          if (!isAiPanelWindowOpen()) setAiPanelVisible(true);
          void getChatController()
            ?.start()
            .then(() => getChatController()?.newChat());
        },
      }),
      registerCommand({
        id: "ai.cancelAll",
        title: () => t("cmd.ai.cancelAll", "Cancel all AI tasks"),
        enabled: () => getAiJobs().some((j) => !isJobFinished(j)),
        run: cancelAllJobs,
      }),
      registerCommand({
        id: "ai.clearFinished",
        title: () => t("cmd.ai.clearFinished", "Remove finished AI tasks"),
        enabled: () => getAiJobs().some(isJobFinished),
        run: clearFinishedJobs,
      }),
      registerCommand({
        id: "ai.modelSettings",
        title: () => t("cmd.ai.modelSettings", "AI settings..."),
        description: () =>
          t(
            "cmd.ai.modelSettings.description",
            "Temperature, context length and other settings for each model",
          ),
        run: () => openAiParams(),
      }),
      registerMenuItems(AI_MENU, [
        "ai.ask",
        "ai.chat",
        "ai.chatNew",
        "ai.togglePanel",
        "ai.panelBottom",
        "ai.panelRight",
        "ai.panelWindow",
        "-",
        "ai.cancelAll",
        "ai.clearFinished",
        "-",
        "ai.modelSettings",
      ]),
      ...registerSuggestionUi(),
    ];
    return () => {
      closeAiPanelWindow(false);
      setAiPanelVisible(false);
      closeAiDialog();
      for (const off of offs) off();
    };
  }, source);
  return () => {
    offCommands();
    offHost();
  };
}
