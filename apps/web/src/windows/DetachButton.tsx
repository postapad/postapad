// Editor toolbar button that moves the open note into its own window (the main window keeps only the sidebar).
// Its own component so that only it re-renders when the notes change.
import { useEffect, useState } from "preact/hooks";
import { t } from "../i18n";
import { Icon } from "../icons/Icon";
import { selectedId, subscribeNotes } from "../notes/store";
import { canDetach, detachNote } from "./detach";
import { windowsAvailable } from "./registry";

export function DetachButton() {
  const [id, setId] = useState(selectedId);
  const [can, setCan] = useState(() => canDetach(selectedId()));
  useEffect(
    () =>
      subscribeNotes(() => {
        setId(selectedId());
        setCan(canDetach(selectedId()));
      }),
    [],
  );
  if (!windowsAvailable()) return null;
  const label = t("cmd.window.detach", "Move note to its own window");
  return (
    <button
      type="button"
      class="btn btn--ghost btn--sm"
      aria-label={label}
      title={label}
      disabled={!can}
      data-testid="detach-note"
      onClick={() => {
        // Straight from the click: the browser opens a window only inside the user's gesture.
        if (id !== null && canDetach(id)) detachNote(id);
      }}
    >
      <Icon name="popout" size="sm" />
    </button>
  );
}
