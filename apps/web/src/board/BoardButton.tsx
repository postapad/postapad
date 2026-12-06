// The sticky board's own button at the right end of the app bar. It does what View > Show sticky board does.
import { useEffect, useState } from "preact/hooks";
import { t, useLang } from "../i18n";
import { Icon } from "../icons/Icon";
import { useBoardAvailable } from "./device";
import { isBoardVisible, subscribeBoard, toggleBoard } from "./store";
import "./board.css";

export function BoardButton() {
  useLang();
  const [, set] = useState(0);
  useEffect(() => subscribeBoard(() => set((n) => n + 1)), []);
  if (!useBoardAvailable()) return null;
  const label = t("cmd.view.toggleBoard", "Show sticky board");
  return (
    <button
      type="button"
      class="btn btn--ghost btn--sm board-toggle"
      data-testid="board-toggle"
      aria-pressed={isBoardVisible()}
      aria-label={label}
      title={label}
      onClick={toggleBoard}
    >
      <Icon name="board" size="sm" />
      <span class="board-toggle-label">{t("board.button", "Board")}</span>
    </button>
  );
}
