// All / Recent / Archived / Pinned as a segmented tab list (roving tabindex, arrow keys move).
import { isComposingKey } from "../../ime-key";
import { DASHBOARD_TABS, type DashboardTab } from "@postapad/core";
import { useEffect, useRef, useState } from "preact/hooks";
import { t, useLang } from "../../i18n";
import { getDashState, setTab, subscribeDash } from "./state";

const LABELS: Record<DashboardTab, () => string> = {
  all: () => t("dash.tab.all", "All"),
  recent: () => t("dash.tab.recent", "Recent"),
  archived: () => t("dash.tab.archived", "Archived"),
  pinned: () => t("dash.tab.pinned", "Pinned"),
};

export function Tabs() {
  useLang();
  const [, set] = useState(0);
  useEffect(() => subscribeDash(() => set((n) => n + 1)), []);
  const list = useRef<HTMLDivElement>(null);
  const active = getDashState().tab;
  const move = (to: number) => {
    const next = DASHBOARD_TABS[(to + DASHBOARD_TABS.length) % DASHBOARD_TABS.length]!;
    setTab(next);
    queueMicrotask(() => list.current?.querySelector<HTMLElement>(`[data-tab="${next}"]`)?.focus());
  };
  return (
    <div class="dash-tabs-row">
      <div
        class="dash-tabs"
        role="tablist"
        ref={list}
        aria-label={t("views.dashboard", "Dashboard")}
        onKeyDown={(e) => {
          if (isComposingKey(e)) return;
          const i = DASHBOARD_TABS.indexOf(active);
          if (e.key === "ArrowRight") move(i + 1);
          else if (e.key === "ArrowLeft") move(i - 1);
          else if (e.key === "Home") move(0);
          else if (e.key === "End") move(DASHBOARD_TABS.length - 1);
          else return;
          e.preventDefault();
        }}
      >
        {DASHBOARD_TABS.map((id) => (
          <button
            key={id}
            type="button"
            role="tab"
            class="dash-tab"
            data-tab={id}
            data-testid={`dash-tab-${id}`}
            aria-selected={id === active}
            tabIndex={id === active ? 0 : -1}
            onClick={() => setTab(id)}
          >
            {LABELS[id]()}
          </button>
        ))}
      </div>
    </div>
  );
}
