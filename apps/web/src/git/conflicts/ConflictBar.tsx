// A bar above the editor of a `Conflict:` note: says what the note is and opens the conflict view.
import { useEffect, useState } from "preact/hooks";
import { t, useLang } from "../../i18n";
import { selectedEntry, subscribeNotes } from "../../notes/store";
import { isConflictTitle } from "./model";
import { requestConflict } from "./request";

export function ConflictBar() {
  useLang();
  const [, bump] = useState(0);
  useEffect(() => subscribeNotes(() => bump((n) => n + 1)), []);
  const e = selectedEntry();
  if (e?.trashedAt !== null || !isConflictTitle(e.title)) return null;
  return (
    <div class="editor-banners">
      <div class="editor-banner" role="status" data-testid="conflict-bar">
        <p>
          {t(
            "conflict.bar",
            "This is your version of a note that was also changed on another device. The other version is in the original note.",
          )}
        </p>
        <div class="editor-banner-actions">
          <button
            type="button"
            class="btn btn--sm"
            data-testid="conflict-bar-open"
            onClick={(ev) => requestConflict({ conflictId: e.id, opener: ev.currentTarget })}
          >
            {t("conflict.bar.open", "Compare and resolve…")}
          </button>
        </div>
      </div>
    </div>
  );
}
