// Phone card list (container < 448 px): one card per note with a checkbox slot, pin, title, group path,
// label chips and the updated time. Virtualized like the table; same cursor, keys and selection seams.
import { isComposingKey } from "../../ime-key";
import { useEffect, useRef, useState } from "preact/hooks";
import type { JSX } from "preact";
import { t, getLang, useLang } from "../../i18n";
import { Icon } from "../../icons/Icon";
import { getLabelDefs } from "../../labels/store";
import { dashboardLabels } from "./labels";
import { canWrite, setPinned } from "../../notes/store";
import { revealOffset, visibleRange } from "../../notes/virtual";
import type { NoteEntry } from "../../notes/model";
import { SelectCell } from "./SelectCell";
import { openFromDashboard, openOnDoubleClick } from "./Row";
import { fullDateTime, relativeTime } from "./format";
import { handleTableKey } from "./keys";
import { getDashState, setCursor, subscribeDash } from "./state";
import "./dashboard-phone.css";

const OVERSCAN = 6;
const FALLBACK_CARD = 68;
const FALLBACK_VIEWPORT = 600;
const MAX_CHIPS = 2;

function Chips({ entry }: { entry: NoteEntry }) {
  const labels = dashboardLabels(entry);
  if (!labels || labels.length === 0) return null;
  const defs = getLabelDefs();
  const shown = labels.slice(0, MAX_CHIPS);
  const more = labels.length - shown.length;
  return (
    <span class="dash-chips">
      {shown.map((name) => {
        const def = defs.find((d) => d.name === name);
        return (
          <span key={name} class={`dash-chip label-swatch-${def?.color ?? "gray"}`}>
            <span class="dash-chip-dot" aria-hidden="true" />
            <span class="dash-chip-name">{name}</span>
          </span>
        );
      })}
      {more > 0 && (
        <span class="dash-chip-more">{t("dash.labels.more", "+{count}", { count: more })}</span>
      )}
    </span>
  );
}

function Card(p: {
  entry: NoteEntry;
  index: number;
  top: number;
  height: number;
  cursor: boolean;
}) {
  const e = p.entry;
  const title = e.untitled ? t("sidebar.untitled", "Untitled") : e.title;
  const lang = getLang();
  const disabled = e.readOnly || !canWrite();
  return (
    <div
      class="dash-card"
      role="listitem"
      data-testid="dash-card"
      data-id={e.id}
      data-cursor={p.cursor ? "true" : "false"}
      style={{ top: `${p.top}px`, height: `${p.height}px` }}
      onPointerDown={() => setCursor(p.index)}
      onDblClick={openOnDoubleClick(e.id)}
    >
      <SelectCell entry={e} index={p.index} />
      <button
        type="button"
        class="dash-pin"
        data-pinned={e.pinned ? "true" : "false"}
        aria-pressed={e.pinned}
        disabled={disabled}
        data-testid="dash-pin"
        aria-label={
          e.pinned
            ? t("dash.row.unpin", "Unpin {title}", { title })
            : t("dash.row.pin", "Pin {title}", { title })
        }
        onClick={() => void setPinned(e.id, !e.pinned)}
      >
        <Icon name="pin" size="sm" />
      </button>
      <div class="dash-card-main">
        <div class="dash-card-top">
          <button
            type="button"
            class="dash-name"
            data-testid="dash-open"
            onClick={() => openFromDashboard(e.id)}
          >
            {title}
          </button>
          <span class="dash-card-updated" title={fullDateTime(e.modified, lang)}>
            {relativeTime(e.modified, lang)}
          </span>
        </div>
        <div class="dash-card-sub">
          {e.group !== "" && <span class="dash-path">{e.group}</span>}
          <Chips entry={e} />
        </div>
      </div>
    </div>
  );
}

export function CardList({ rows }: { rows: readonly NoteEntry[] }): JSX.Element {
  useLang();
  const [, tick] = useState(0);
  useEffect(() => subscribeDash(() => tick((n) => n + 1)), []);
  const scroller = useRef<HTMLDivElement>(null);
  const probe = useRef<HTMLDivElement>(null);
  const [cardHeight, setCardHeight] = useState(FALLBACK_CARD);
  const [viewport, setViewport] = useState(FALLBACK_VIEWPORT);
  const [scrollTop, setScrollTop] = useState(0);
  const cursor = getDashState().cursor;

  useEffect(() => {
    const el = scroller.current;
    const pr = probe.current;
    if (!el) return;
    const read = () => {
      if (el.clientHeight > 0) setViewport(el.clientHeight);
      const h = pr?.offsetHeight ?? 0;
      if (h > 0) setCardHeight(h);
    };
    read();
    if (typeof ResizeObserver !== "function") return;
    const ro = new ResizeObserver(read);
    ro.observe(el);
    if (pr) ro.observe(pr);
    return () => ro.disconnect();
  }, []);

  useEffect(() => {
    const el = scroller.current;
    if (el && el.scrollTop !== scrollTop) setScrollTop(el.scrollTop);
  }, [rows.length]);

  useEffect(() => {
    const el = scroller.current;
    if (!el || rows.length === 0) return;
    const next = revealOffset(
      Math.min(cursor, rows.length - 1),
      cardHeight,
      el.scrollTop,
      el.clientHeight || viewport,
    );
    if (next !== null) {
      el.scrollTop = next;
      setScrollTop(el.scrollTop);
    }
  }, [cursor]);

  const idx = visibleRange({
    count: rows.length,
    rowHeight: cardHeight,
    scrollTop,
    viewportHeight: viewport,
    overscan: OVERSCAN,
    keep: [cursor],
  });

  return (
    <div class="dash-cards" data-testid="dash-cards">
      <div
        class="dash-scroll"
        ref={scroller}
        role="list"
        aria-label={t("dash.cards.label", "Notes")}
        tabIndex={0}
        data-testid="dash-scroll"
        onScroll={(e) => setScrollTop(e.currentTarget.scrollTop)}
        onKeyDown={(e) => {
          if (isComposingKey(e)) return;
          const pageRows = Math.max(
            1,
            Math.floor((scroller.current?.clientHeight ?? viewport) / cardHeight),
          );
          handleTableKey(e, { rows, cursor, pageRows });
        }}
      >
        <div class="dash-card-probe" ref={probe} aria-hidden="true" />
        <div class="dash-rows" style={{ height: `${rows.length * cardHeight}px` }}>
          {idx.map((i) => (
            <Card
              key={rows[i]!.id}
              entry={rows[i]!}
              index={i}
              top={i * cardHeight}
              height={cardHeight}
              cursor={i === cursor}
            />
          ))}
        </div>
      </div>
    </div>
  );
}
