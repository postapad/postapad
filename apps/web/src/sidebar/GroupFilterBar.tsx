// Shown above the note list while it is limited to one group: the way back up (a back button, a breadcrumb whose
// root is "All notes", Backspace or Alt+Left while the sidebar has focus) and the group's path.
import { useLayoutEffect, useRef } from "preact/hooks";
import { IconButton } from "../icons/IconButton";
import { useLang, t } from "../i18n";
import { setGroupFilter } from "../notes/store";
import { filterCrumbs, groupUp, isGroupUpKey, typingTarget } from "./groupNav";
import "./sidebar.css";

export function GroupFilterBar({ group }: { group: string | null }) {
  useLang();
  const bar = useRef<HTMLDivElement>(null);
  // A layout effect: the key works from the moment the bar is on screen, not after the next frame.
  useLayoutEffect(() => {
    if (group === null) return;
    const onKey = (e: KeyboardEvent) => {
      const target = e.target instanceof Element ? e.target : null;
      const root = bar.current?.parentElement;
      if (!target || !root?.contains(target) || !isGroupUpKey(e)) return;
      if (typingTarget(target)) return;
      // Backspace on a note row is the Mac "delete" key there; only Alt+Left goes up from a note.
      if (e.key === "Backspace" && target.closest(".note-row, [data-testid='group-note']")) return;
      e.preventDefault();
      setGroupFilter(groupUp(group));
    };
    document.addEventListener("keydown", onKey);
    return () => document.removeEventListener("keydown", onKey);
  }, [group]);
  if (group === null) return null;
  const crumbs = filterCrumbs(group);
  const upLabel =
    groupUp(group) === null
      ? t("group.filter.upAll", "Back to all notes")
      : t("group.filter.up", "Up one group");
  return (
    <div class="group-filter" data-testid="group-filter" ref={bar}>
      <div class="group-filter-main">
        <IconButton
          icon="back"
          size="sm"
          label={upLabel}
          title={`${upLabel} (Backspace)`}
          data-testid="group-filter-up"
          onClick={() => setGroupFilter(groupUp(group))}
        />
        <nav class="group-crumbs" aria-label={t("group.filter.label", "Showing notes in group")}>
          <ol>
            {crumbs.map((c, i) => {
              const last = i === crumbs.length - 1;
              const name =
                c.name === null
                  ? t("group.filter.root", "All notes")
                  : c.name === ""
                    ? t("group.root", "No group")
                    : c.name;
              return (
                <li key={c.path ?? "\u0000root"} aria-current={last ? "location" : undefined}>
                  {last ? (
                    name
                  ) : (
                    <button
                      type="button"
                      class="group-crumb"
                      data-testid={c.path === null ? "group-crumb-root" : "group-crumb"}
                      onClick={() => setGroupFilter(c.path)}
                    >
                      {name}
                    </button>
                  )}
                </li>
              );
            })}
          </ol>
        </nav>
      </div>
      <button
        type="button"
        class="view-tab"
        data-testid="group-filter-clear"
        onClick={() => setGroupFilter(null)}
      >
        {t("group.filter.clear", "Show all notes")}
      </button>
    </div>
  );
}
