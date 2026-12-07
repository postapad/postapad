// The list of unresolved conflicts (notes titled `Conflict: …`), each with a button that opens the conflict view.
// Used by the sync report dialog and by the sync status area in Settings.
import { useEffect, useState } from "preact/hooks";
import { t, useLang } from "../../i18n";
import { subscribeNotes } from "../../notes/store";
import { requestConflict } from "./request";
import { listConflictNotes } from "./resolve";

export function UnresolvedConflicts({ onOpen }: { onOpen?: () => void }) {
  useLang();
  const [, bump] = useState(0);
  useEffect(() => subscribeNotes(() => bump((n) => n + 1)), []);
  const list = listConflictNotes();
  if (list.length === 0)
    return (
      <p class="dialog-note" data-testid="conflicts-none">
        {t("conflict.none", "No unresolved conflicts.")}
      </p>
    );
  return (
    <ul class="report-list" data-testid="conflicts-list">
      {list.map((c) => (
        <li key={c.id} data-testid="conflicts-item">
          <span>{c.title}</span>{" "}
          <button
            type="button"
            class="btn btn--ghost btn--sm"
            data-testid="conflicts-resolve"
            onClick={(e) => {
              onOpen?.();
              requestConflict({ conflictId: c.id, opener: e.currentTarget });
            }}
          >
            {t("conflict.resolve", "Resolve…")}
          </button>
        </li>
      ))}
    </ul>
  );
}
