// Virtualized table: only the rows in the viewport plus an overscan margin are in the DOM (visibleRange).
// The select and edits columns are seams owned by later tasks; keys go to handleTableKey first.
import { isComposingKey } from "../../ime-key";
import { useEffect, useRef, useState } from "preact/hooks";
import { t, useLang } from "../../i18n";
import { revealOffset, visibleRange } from "../../notes/virtual";
import type { NoteEntry } from "../../notes/model";
import { EditsHeader } from "./EditsCell";
import { SelectHeader } from "./SelectCell";
import { Row } from "./Row";
import { handleTableKey } from "./keys";
import { getDashState, setSortKey, subscribeDash } from "./state";

const OVERSCAN = 8;
const FALLBACK_ROW = 50;
const FALLBACK_VIEWPORT = 600;

function useDashTick(): void {
  const [, set] = useState(0);
  useEffect(() => subscribeDash(() => set((n) => n + 1)), []);
}

function SortHeader(p: { cls: string; label: string; k: "title" | "modified"; testid: string }) {
  const s = getDashState().sort;
  const active = s.key === p.k;
  return (
    <div
      class={`dash-cell dash-head-cell ${p.cls}`}
      role="columnheader"
      aria-sort={active ? (s.dir === "asc" ? "ascending" : "descending") : "none"}
    >
      <button
        type="button"
        class="dash-head-btn"
        data-testid={p.testid}
        onClick={() => void setSortKey(p.k, true)}
      >
        {p.label}
        {active && <span aria-hidden="true">{s.dir === "asc" ? " ↑" : " ↓"}</span>}
      </button>
    </div>
  );
}

export function Table({ rows }: { rows: readonly NoteEntry[] }) {
  useLang();
  useDashTick();
  const scroller = useRef<HTMLDivElement>(null);
  const probe = useRef<HTMLDivElement>(null);
  const [rowHeight, setRowHeight] = useState(FALLBACK_ROW);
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
      if (h > 0) setRowHeight(h);
    };
    read();
    if (typeof ResizeObserver !== "function") return;
    const ro = new ResizeObserver(read);
    ro.observe(el);
    if (pr) ro.observe(pr);
    return () => ro.disconnect();
  }, []);

  // The list shrank (filter, tab): keep the scroll position inside the new height.
  useEffect(() => {
    const el = scroller.current;
    if (el && el.scrollTop !== scrollTop) setScrollTop(el.scrollTop);
  }, [rows.length]);

  // The cursor row stays in view after a keyboard move.
  useEffect(() => {
    const el = scroller.current;
    if (!el || rows.length === 0) return;
    const next = revealOffset(
      Math.min(cursor, rows.length - 1),
      rowHeight,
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
    rowHeight,
    scrollTop,
    viewportHeight: viewport,
    overscan: OVERSCAN,
    keep: [cursor],
  });

  return (
    <div
      class="dash-table"
      role="table"
      aria-label={t("views.dashboard", "Dashboard")}
      aria-rowcount={rows.length + 1}
    >
      <div class="dash-head" role="row">
        <SelectHeader rows={rows} />
        <div class="dash-cell dash-head-cell dash-col-pin" role="columnheader">
          <span class="dash-sr">{t("dash.col.pin", "Pinned")}</span>
        </div>
        <SortHeader
          cls="dash-col-name"
          label={t("dash.col.name", "Name")}
          k="title"
          testid="dash-head-name"
        />
        <div class="dash-cell dash-head-cell dash-col-labels" role="columnheader">
          {t("dash.col.labels", "Labels")}
        </div>
        <EditsHeader />
        <SortHeader
          cls="dash-col-updated"
          label={t("dash.col.updated", "Updated")}
          k="modified"
          testid="dash-head-updated"
        />
      </div>
      <div
        class="dash-scroll"
        ref={scroller}
        role="rowgroup"
        tabIndex={0}
        data-testid="dash-scroll"
        onScroll={(e) => setScrollTop(e.currentTarget.scrollTop)}
        onKeyDown={(e) => {
          if (isComposingKey(e)) return;
          const pageRows = Math.max(
            1,
            Math.floor((scroller.current?.clientHeight ?? viewport) / rowHeight),
          );
          handleTableKey(e, { rows, cursor, pageRows });
        }}
      >
        <div class="dash-probe" ref={probe} aria-hidden="true" />
        <div class="dash-rows" style={{ height: `${rows.length * rowHeight}px` }}>
          {idx.map((i) => (
            <Row
              key={rows[i]!.id}
              entry={rows[i]!}
              index={i}
              top={i * rowHeight}
              height={rowHeight}
              cursor={i === cursor}
            />
          ))}
        </div>
      </div>
    </div>
  );
}
