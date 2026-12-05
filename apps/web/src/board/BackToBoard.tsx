// The way back to the sticky board, shown above the editor after a note was opened from a sticker.
import { useEffect, useState } from "preact/hooks";
import { t, useLang } from "../i18n";
import { Icon } from "../icons/Icon";
import { formatShortcut } from "../commands/keymap";
import { isMac } from "../commands/platform";
import { BACK_TO_BOARD_SHORTCUT } from "./commands";
import { useBoardAvailable } from "./device";
import { backToBoard, isBackOffered, subscribeBoard } from "./store";
import "./board.css";

export function BackToBoard() {
  useLang();
  const [, set] = useState(0);
  useEffect(() => subscribeBoard(() => set((n) => n + 1)), []);
  const available = useBoardAvailable();
  if (!isBackOffered() || !available) return null;
  return (
    <nav class="board-back" aria-label={t("board.breadcrumb", "Board")} data-testid="board-back">
      <button
        type="button"
        class="btn btn--ghost btn--sm"
        data-testid="board-back-button"
        onClick={backToBoard}
        title={formatShortcut(BACK_TO_BOARD_SHORTCUT, isMac())}
      >
        <Icon name="chevron" size="sm" /> {t("cmd.view.backToBoard", "Back to board")}
      </button>
    </nav>
  );
}
