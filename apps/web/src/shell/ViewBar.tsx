import { useEffect, useLayoutEffect, useRef, useState } from "preact/hooks";
import { t, useLang } from "../i18n";
import { runCommand } from "../commands/registry";
import { overdueCount } from "../notes/store";
import { useNotes } from "../notes/useNotes";
import { closeViews, getOpenView, subscribeViews, type ViewKind } from "../views/store";

const TABS: readonly { kind: ViewKind; label: () => string }[] = [
  { kind: "dashboard", label: () => t("views.dashboard", "Dashboard") },
  { kind: "labels", label: () => t("views.labels", "Labels") },
  { kind: "checkboxes", label: () => t("views.checkboxes", "Checkboxes") },
  { kind: "calendar", label: () => t("views.calendar", "Calendar") },
  { kind: "due", label: () => t("views.due", "Due") },
  { kind: "graph", label: () => t("views.graph", "Graph") },
  { kind: "split", label: () => t("views.split", "Split") },
  { kind: "recent", label: () => t("views.recent", "Recent") },
  { kind: "links", label: () => t("views.links", "Links") },
  { kind: "attachments", label: () => t("views.attachments", "Attachments") },
];

const MORE_W = 40; // the "more" button plus its gap
const GAP = 2;
const SAFETY = 4; // breathing room so the last tab never touches the edge of the track

/**
 * Sub-navigation at the top of the main pane: one tab per cross-note view (the open one is selected) (the open one is selected; clicking it again closes the panel). Tabs that do not fit move into a "more" menu; nothing is ever clipped.
 */
export function ViewBar() {
  useLang();
  useNotes();
  const [open, setOpen] = useState<ViewKind | null>(getOpenView());
  const [fit, setFit] = useState(TABS.length);
  const [more, setMore] = useState(false);
  const barRef = useRef<HTMLDivElement>(null);
  const listRef = useRef<HTMLDivElement>(null);
  const [rovingIdx, setRovingIdx] = useState(0);
  useEffect(() => {
    const off = subscribeViews(() => setOpen(getOpenView()));
    setOpen(getOpenView());
    return off;
  }, []);
  const overdue = overdueCount();

  const measure = () => {
    const bar = barRef.current;
    const list = listRef.current;
    if (!bar || !list) return;
    // The room is the bar's content box minus the tab track's own padding and border (cubical's pill track).
    const px = (v: string): number => parseFloat(v) || 0;
    const bs = getComputedStyle(bar);
    const ls = getComputedStyle(list);
    const room =
      bar.clientWidth -
      px(bs.paddingLeft) -
      px(bs.paddingRight) -
      (px(ls.paddingLeft) +
        px(ls.paddingRight) +
        px(ls.borderLeftWidth) +
        px(ls.borderRightWidth)) -
      SAFETY;
    const widths = [...list.querySelectorAll<HTMLElement>('[role="tab"]')].map(
      (el) => el.offsetWidth,
    );
    const total = widths.reduce((a, w) => a + w + GAP, 0);
    let n = widths.length;
    if (total > room) {
      let used = MORE_W;
      n = 0;
      for (const w of widths) {
        if (used + w + GAP > room) break;
        used += w + GAP;
        n++;
      }
    }
    setFit((cur) => (cur === n ? cur : n));
  };
  // Purely visual: the cubical selection pill is moved under the selected tab (CSS transform transition).
  const indRef = useRef<HTMLSpanElement>(null);
  const place = () => {
    const list = listRef.current;
    const ind = indRef.current;
    if (!list || !ind) return;
    const tab = list.querySelector<HTMLElement>(
      '[role="tab"][aria-selected="true"]:not([data-overflow="true"])',
    );
    if (!tab) {
      ind.dataset.on = "false";
      return;
    }
    // Fire-and-forget squash while the pill slides to another tab (nothing waits for it).
    if (
      ind.dataset.ready === "true" &&
      ind.dataset.on === "true" &&
      ind.style.getPropertyValue("--ind-x") !== `${tab.offsetLeft}px` &&
      document.documentElement.dataset.style === "cubical" &&
      !matchMedia("(prefers-reduced-motion: reduce)").matches
    )
      ind.animate([{ scale: "1 1" }, { scale: "1.1 0.92", offset: 0.4 }, { scale: "1 1" }], {
        duration: 320,
        easing: "ease-out",
      });
    ind.style.setProperty("--ind-x", `${tab.offsetLeft}px`);
    ind.style.setProperty("--ind-y", `${tab.offsetTop}px`);
    ind.style.setProperty("--ind-w", `${tab.offsetWidth}px`);
    ind.style.setProperty("--ind-h", `${tab.offsetHeight}px`);
    ind.dataset.on = "true";
  };
  useLayoutEffect(measure);
  useLayoutEffect(place);
  useEffect(() => {
    const id = requestAnimationFrame(() => {
      if (indRef.current) indRef.current.dataset.ready = "true";
    });
    return () => cancelAnimationFrame(id);
  }, []);
  useEffect(() => {
    const bar = barRef.current;
    if (!bar) return;
    const ro = new ResizeObserver(() => {
      measure();
      place();
    });
    ro.observe(bar);
    return () => ro.disconnect();
  }, []);

  useEffect(() => {
    if (!more) return;
    const onDown = (e: Event) => {
      if (!barRef.current?.querySelector(".viewbar-more")?.contains(e.target as Node))
        setMore(false);
    };
    document.addEventListener("pointerdown", onDown, true);
    return () => document.removeEventListener("pointerdown", onDown, true);
  }, [more]);

  useEffect(() => {
    if (more)
      barRef.current?.querySelector<HTMLElement>('.viewbar-menu [role="menuitem"]')?.focus();
  }, [more]);

  const go = (kind: ViewKind) => {
    setMore(false);
    if (getOpenView() === kind)
      closeViews(); // the active tab again closes the panel
    else void runCommand(`view.${kind}`);
  };
  const hidden = TABS.slice(fit);
  const activeHidden = hidden.some((tab) => tab.kind === open);
  // The count sits on Due; Calendar only shows a small dot (the same number twice read as noise).
  const badge = (kind: ViewKind) =>
    overdue > 0 && kind === "due" ? (
      <span
        class="view-badge"
        data-testid={`overdue-badge-${kind}`}
        title={t("views.overdueN", "{n} overdue", { n: overdue })}
      >
        {t("views.overdueN", "{n} overdue", { n: overdue })}
      </span>
    ) : overdue > 0 && kind === "calendar" ? (
      <span
        class="view-dot"
        data-testid="overdue-dot-calendar"
        role="img"
        aria-label={t("views.overdueN", "{n} overdue", { n: overdue })}
        title={t("views.overdueN", "{n} overdue", { n: overdue })}
      />
    ) : null;

  const onTabKey = (e: KeyboardEvent, i: number) => {
    const last = Math.min(fit, TABS.length) - 1;
    const to =
      e.key === "ArrowRight"
        ? (i + 1) % (last + 1)
        : e.key === "ArrowLeft"
          ? (i - 1 + last + 1) % (last + 1)
          : e.key === "Home"
            ? 0
            : e.key === "End"
              ? last
              : null;
    if (to === null) return;
    e.preventDefault();
    setRovingIdx(to);
    listRef.current?.querySelectorAll<HTMLElement>('[role="tab"]')[to]?.focus();
  };
  const tabbable = open !== null ? TABS.findIndex((x) => x.kind === open) : rovingIdx;

  return (
    <div class="viewbar" ref={barRef}>
      <div
        class="viewbar-tabs"
        role="tablist"
        aria-label={t("views.title", "Cross-note views")}
        ref={listRef}
      >
        <span class="viewbar-indicator" aria-hidden="true" ref={indRef} data-on="false" />
        {TABS.map((tab, i) => (
          <button
            key={tab.kind}
            type="button"
            role="tab"
            class="view-tab"
            data-testid={`open-${tab.kind}`}
            aria-selected={open === tab.kind}
            tabIndex={i < fit && i === (tabbable < fit ? tabbable : 0) ? 0 : -1}
            data-overflow={i >= fit ? "true" : undefined}
            onFocus={() => i < fit && setRovingIdx(i)}
            onClick={() => go(tab.kind)}
            onKeyDown={(e) => onTabKey(e, i)}
          >
            <span class="view-label">{tab.label()}</span>
            {badge(tab.kind)}
          </button>
        ))}
      </div>
      {hidden.length > 0 && (
        <div class="viewbar-more">
          <button
            type="button"
            class="view-tab viewbar-more-btn"
            data-testid="viewbar-more"
            aria-haspopup="menu"
            aria-expanded={more}
            aria-selected={undefined}
            data-active={activeHidden ? "true" : undefined}
            aria-label={t("views.more", "More views")}
            title={t("views.more", "More views")}
            onClick={() => setMore(!more)}
            onKeyDown={(e) => {
              if (e.key === "Escape") setMore(false);
            }}
          >
            <span aria-hidden="true">…</span>
          </button>
          {more && (
            <div
              class="viewbar-menu"
              role="menu"
              aria-label={t("views.more", "More views")}
              onKeyDown={(e) => {
                const items = [
                  ...e.currentTarget.querySelectorAll<HTMLElement>('[role="menuitem"]'),
                ];
                const at = items.indexOf(document.activeElement as HTMLElement);
                if (e.key === "ArrowDown") items[(at + 1) % items.length]?.focus();
                else if (e.key === "ArrowUp")
                  items[(at - 1 + items.length) % items.length]?.focus();
                else if (e.key === "Escape") {
                  setMore(false);
                  e.currentTarget.parentElement
                    ?.querySelector<HTMLElement>(".viewbar-more-btn")
                    ?.focus();
                } else return;
                e.preventDefault();
              }}
            >
              {hidden.map((tab) => (
                <button
                  key={tab.kind}
                  type="button"
                  role="menuitem"
                  class="menu-item"
                  data-testid={`more-${tab.kind}`}
                  onClick={() => go(tab.kind)}
                >
                  <span class="menu-check" aria-hidden="true">
                    {open === tab.kind ? "✓" : ""}
                  </span>
                  <span class="menu-label">{tab.label()}</span>
                </button>
              ))}
            </div>
          )}
        </div>
      )}
    </div>
  );
}
