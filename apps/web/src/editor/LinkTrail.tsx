// The trail of notes followed through note links, above the editor: `← A › B › C` (C is the open note). The back
// button and each earlier crumb go back to that note; the trail then ends there (link-trail.ts).
import { useEffect, useState } from "preact/hooks";
import { t, useLang } from "../i18n";
import { Icon } from "../icons/Icon";
import { getEntry, openNote, selectedId, subscribeNotes } from "../notes";
import { showToast } from "../shell/toast";
import { dropFromTrail, goingBack, linkTrail, subscribeTrail } from "./link-trail";

const titleOf = (id: string): string => {
  const e = getEntry(id);
  return !e || e.untitled ? t("sidebar.untitled", "Untitled") : e.title;
};

function goBack(index: number): void {
  const id = goingBack(index);
  if (id === undefined) return;
  void openNote(id)
    .then((rec) => {
      if (rec) return;
      dropFromTrail(id);
      showToast(t("trail.gone", "That note no longer exists."), undefined, 4000);
    })
    .catch((err: unknown) => {
      console.warn("going back along the link trail failed", err);
    });
}

export function LinkTrail() {
  useLang();
  const [, bump] = useState(0);
  useEffect(() => {
    const offTrail = subscribeTrail(() => bump((n) => n + 1));
    const offNotes = subscribeNotes(() => bump((n) => n + 1)); // titles change
    return () => {
      offTrail();
      offNotes();
    };
  }, []);
  const trail = linkTrail();
  const current = selectedId();
  if (trail.length === 0 || current === null) return null;
  const back = trail.length - 1;
  const backTitle = titleOf(trail[back]!);
  return (
    <nav
      class="link-trail"
      aria-label={t("trail.label", "Followed links")}
      data-testid="link-trail"
    >
      <button
        type="button"
        class="btn btn--ghost btn--sm link-trail-back"
        data-testid="link-trail-back"
        aria-label={t("trail.back", "Back to {title}", { title: backTitle })}
        title={t("trail.back", "Back to {title}", { title: backTitle })}
        onClick={() => goBack(back)}
      >
        <Icon name="chevron" size="sm" />
      </button>
      <ol>
        {trail.map((id, i) => (
          <li key={`${String(i)}:${id}`}>
            <button
              type="button"
              class="editor-crumb"
              data-testid="link-trail-crumb"
              title={t("trail.back", "Back to {title}", { title: titleOf(id) })}
              onClick={() => goBack(i)}
            >
              {titleOf(id)}
            </button>
            <span class="editor-crumbs-sep" aria-hidden="true">
              ›
            </span>
          </li>
        ))}
        <li>
          <span class="link-trail-current" aria-current="page" data-testid="link-trail-current">
            {titleOf(current)}
          </span>
        </li>
      </ol>
    </nav>
  );
}
