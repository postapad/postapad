// The open note's group path above the editor (`work › meetings`). Each segment opens that group in the sidebar.
import { useEffect, useState } from "preact/hooks";
import { t, useLang } from "../i18n";
import { selectedEntry, setGroupFilter, subscribeNotes } from "../notes";
import { setSettings } from "../settings";

/** The path down to each segment: `"work/meetings"` → `["work", "work/meetings"]`. */
export function groupCrumbs(group: string): { name: string; path: string }[] {
  const out: { name: string; path: string }[] = [];
  for (const name of group.split("/")) {
    if (name === "") continue;
    const path = out.length === 0 ? name : `${out[out.length - 1]!.path}/${name}`;
    out.push({ name, path });
  }
  return out;
}

function openGroupInSidebar(path: string): void {
  setSettings({ sidebarVisible: true });
  setGroupFilter(path);
}

export function Breadcrumb() {
  const [, bump] = useState(0);
  useEffect(() => subscribeNotes(() => bump((n) => n + 1)), []);
  useLang();
  const entry = selectedEntry();
  const crumbs = entry ? groupCrumbs(entry.group) : [];
  if (crumbs.length === 0) return null;
  return (
    <nav class="editor-crumbs" aria-label={t("crumb.label", "Note group")}>
      <ol>
        {crumbs.map((c, i) => (
          <li key={c.path}>
            {i > 0 && (
              <span class="editor-crumbs-sep" aria-hidden="true">
                ›
              </span>
            )}
            <button
              type="button"
              class="editor-crumb"
              title={t("crumb.open", "Show {group} in the sidebar", { group: c.path })}
              onClick={() => openGroupInSidebar(c.path)}
            >
              {c.name}
            </button>
          </li>
        ))}
      </ol>
    </nav>
  );
}
