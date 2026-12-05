// Notices about the revision history above the editor: snapshots the keep rule removed (pruning is never silent)
// and automatic snapshots stopped because storage is full.
import { useEffect, useState } from "preact/hooks";
import { t, useLang } from "../i18n";
import { getEntry } from "../notes/store";
import { requestHistory } from "./request";
import {
  dismissRevisionNotice,
  getRevisionNotices,
  subscribeRevisionNotices,
  type RevisionNotice,
} from "./state";

function noteTitle(id: string): string {
  const e = getEntry(id);
  if (!e) return "";
  return e.untitled ? t("sidebar.untitled", "Untitled") : e.title;
}

function text(n: RevisionNotice): string {
  if (n.kind === "pruned")
    return t(
      "history.notice.pruned",
      "History of “{title}”: {count} older snapshots were removed by the keep rule (all for 7 days, then one a day for 90 days, then one a week; at most 200).",
      { title: noteTitle(n.noteId), count: n.count },
    );
  return t(
    "history.notice.full",
    "Storage is full: automatic history snapshots are paused. Your notes and existing snapshots are untouched; no snapshot is removed to make room.",
  );
}

export function RevisionNotices() {
  useLang();
  const [, bump] = useState(0);
  useEffect(() => {
    const off = subscribeRevisionNotices(() => bump((n) => n + 1));
    bump((n) => n + 1);
    return off;
  }, []);
  const list = getRevisionNotices();
  if (list.length === 0) return null;
  return (
    <div class="editor-banners">
      {list.map((n) => (
        <div
          key={`${n.kind}:${n.noteId}`}
          class={n.kind === "full" ? "editor-banner editor-banner--warn" : "editor-banner"}
          role={n.kind === "full" ? "alert" : "status"}
          data-testid={`history-notice-${n.kind}`}
        >
          <p>{text(n)}</p>
          <div class="editor-banner-actions">
            <button
              type="button"
              class="btn btn--ghost btn--sm"
              onClick={(e) =>
                requestHistory({ id: n.noteId, opener: e.currentTarget as HTMLElement })
              }
            >
              {t("history.notice.open", "Open history")}
            </button>
            <button
              type="button"
              class="btn btn--ghost btn--sm"
              onClick={() => dismissRevisionNotice(n)}
            >
              {t("editor.dismiss", "Dismiss")}
            </button>
          </div>
        </div>
      ))}
    </div>
  );
}
