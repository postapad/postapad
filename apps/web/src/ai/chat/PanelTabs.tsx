// "Tasks | Chat | Ideas" at the top of the AI panel. Arrow keys move between the tabs, Enter or Space selects.
import { useRef } from "preact/hooks";
import type { AiPanelTab } from "@postapad/core";
import { t } from "../../i18n";

const TABS: readonly AiPanelTab[] = ["tasks", "chat", "ideas"];

export function PanelTabs({
  tab,
  onSelect,
  badges,
  hide,
}: {
  tab: AiPanelTab;
  onSelect: (t: AiPanelTab) => void;
  /** Running counts per tab (0 = none). */
  badges: Record<AiPanelTab, number>;
  /** Tabs not offered (Ideas while Dreaming is off). */
  hide?: readonly AiPanelTab[];
}) {
  const refs = useRef<Record<string, HTMLButtonElement | null>>({});
  const tabs = TABS.filter((k) => !hide?.includes(k));
  const label = (k: AiPanelTab): string =>
    k === "tasks"
      ? t("ai.tab.tasks", "Tasks")
      : k === "chat"
        ? t("ai.tab.chat", "Chat")
        : t("ai.tab.ideas", "Ideas");
  return (
    <div class="ai-tabs" role="tablist" aria-label={t("ai.tab.label", "AI panel")}>
      {tabs.map((k, i) => (
        <button
          key={k}
          type="button"
          role="tab"
          id={`ai-tab-${k}`}
          class="ai-tab"
          data-testid={`ai-tab-${k}`}
          aria-selected={tab === k}
          tabIndex={tab === k ? 0 : -1}
          ref={(el) => void (refs.current[k] = el)}
          onClick={() => onSelect(k)}
          onKeyDown={(e) => {
            if (e.key !== "ArrowRight" && e.key !== "ArrowLeft") return;
            e.preventDefault();
            const next = tabs[(i + (e.key === "ArrowRight" ? 1 : tabs.length - 1)) % tabs.length]!;
            onSelect(next);
            refs.current[next]?.focus();
          }}
        >
          {label(k)}
          {badges[k] > 0 && <span class="ai-tab-badge"> ({badges[k]})</span>}
        </button>
      ))}
    </div>
  );
}
