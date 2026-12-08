// Cross-note views (labels roll-up, checkbox roll-up). Rendered over the editor pane while a view is open.
import { isComposingKey } from "../ime-key";
import { useEffect, useRef, useState } from "preact/hooks";
import { t, useLang } from "../i18n";
import { getLabelDefs, subscribeLabels } from "../labels/store";
import { Icon } from "../icons/Icon";
import { IconButton } from "../icons/IconButton";
import { setBoardVisible } from "../board/store";
import { useBoardAvailable } from "../board/device";
import { openNote } from "../notes/store";
import { formatStamp, stampNow } from "../labels/stamp";
import { requestReveal } from "../editor/reveal";
import {
  filterChecks,
  groupLabels,
  planSetLabelResolved,
  planToggleCheck,
  type CheckHit,
  type LabelHit,
  type ScannedNote,
} from "./aggregate";
import {
  closeViews,
  getViewsWidth,
  isViewExpanded,
  setViewExpanded,
  setViewsWidth,
  VIEWS_WIDTH,
  getOpenView,
  getHideResolved,
  getResolvedOrder,
  setResolvedOrder,
  getRollup,
  noteWriteDeps,
  setHideResolved,
  subscribeHideResolved,
  subscribeRollup,
  subscribeViews,
} from "./store";
import { AttachmentsView } from "../attachments/AttachmentsView";
import { GraphView } from "./graph/GraphView";
import { SplitView } from "./split/SplitView";
import { CalendarView } from "./calendar/CalendarView";
import { DueView } from "./calendar/DueView";
import { RecentView } from "./recent/RecentView";
import { LinksView } from "./links/LinksView";
import { writeBack, type WriteResult } from "./writeback";
import { Snippet } from "./SnippetText";
import { DashboardView } from "./dashboard/DashboardView";
import { clearSelection, getSelectedIds } from "./dashboard/selection";
import { getView, registerView } from "./registry";
import "./views.css";

function useTick(subscribe: (fn: () => void) => () => void): void {
  const [, set] = useState(0);
  useEffect(() => {
    const off = subscribe(() => set((n) => n + 1));
    set((n) => n + 1); // a change between the first render and this subscription
    return off;
  }, []);
}

const messageFor = (r: WriteResult): string | null =>
  r === "ok"
    ? null
    : r === "stale"
      ? t(
          "views.msg.stale",
          "That note changed, so nothing was written. The list has been refreshed.",
        )
      : r === "conflict"
        ? t(
            "views.msg.conflict",
            "The note was changed elsewhere and could not be updated. Nothing was overwritten; try again.",
          )
        : r === "read-only"
          ? t("views.msg.readOnly", "That note is read-only and was not changed.")
          : t("views.msg.failed", "The note could not be saved. Nothing was changed.");

const noteTitle = (n: ScannedNote): string =>
  n.untitled ? t("sidebar.untitled", "Untitled") : n.title;

function goTo(id: string, line: number): void {
  requestReveal({ id, line });
  void openNote(id);
  closeViews();
}

function NoteLink({ note, line }: { note: ScannedNote; line: number }) {
  return (
    <button
      type="button"
      class="views-note"
      data-testid="views-note"
      onClick={() => goTo(note.id, line)}
    >
      {noteTitle(note)}
    </button>
  );
}

function HideResolved({ label }: { label: string }) {
  return (
    <label class="views-hide">
      <input
        type="checkbox"
        data-testid="views-hide-resolved"
        checked={getHideResolved()}
        onChange={(e) => setHideResolved(e.currentTarget.checked)}
      />{" "}
      {label}
    </label>
  );
}

/** The resolve time of a done item, in the UI language and the device's time zone (nothing when unknown). */
/** The "Resolved" column header: toggles newest first / oldest first (items without a time stay last). */
function ResolvedSort() {
  const newest = getResolvedOrder() === "newest";
  return (
    <button
      type="button"
      class="views-sort"
      data-testid="sort-resolved"
      data-order={newest ? "newest" : "oldest"}
      aria-label={
        newest
          ? t("views.sort.newest", "Resolved date, newest first")
          : t("views.sort.oldest", "Resolved date, oldest first")
      }
      onClick={() => setResolvedOrder(newest ? "oldest" : "newest")}
    >
      {t("views.sort.resolved", "Resolved")} {newest ? "▼" : "▲"}
    </button>
  );
}

function ResolvedAt({ at }: { at: string | null }) {
  const lang = useLang();
  if (at === null) return null;
  return (
    <time class="views-time" data-testid="resolved-at" dateTime={at} title={at}>
      {formatStamp(at, lang)}
    </time>
  );
}

function LabelRow({
  note,
  hit,
  names,
  run,
}: {
  note: ScannedNote;
  hit: LabelHit;
  names: string[];
  run: (p: (text: string) => string | null, id: string) => void;
}) {
  return (
    <li class="views-row" data-testid="label-row" data-resolved={hit.resolved ? "true" : undefined}>
      <button
        type="button"
        class="views-toggle"
        data-testid="label-toggle"
        aria-pressed={hit.resolved}
        title={
          hit.resolved
            ? t("views.label.unresolve", "Mark as open")
            : t("views.label.resolve", "Mark as resolved")
        }
        onClick={() =>
          run((text) => planSetLabelResolved(text, names, hit, !hit.resolved, stampNow()), note.id)
        }
      >
        <Icon name="check" size="sm" />
        <span class="sr-only">
          {hit.resolved
            ? t("views.label.unresolve", "Mark as open")
            : t("views.label.resolve", "Mark as resolved")}
        </span>
      </button>
      <span class="views-main">
        <Snippet text={hit.snippet} testid="label-snippet" />
        <NoteLink note={note} line={hit.line} />
      </span>
      <ResolvedAt at={hit.resolvedAt} />
    </li>
  );
}

function LabelsView({ run }: { run: (p: (text: string) => string | null, id: string) => void }) {
  const { notes } = getRollup();
  const defs = getLabelDefs();
  const names = defs.map((l) => l.name);
  const groups = groupLabels(notes, names, getResolvedOrder());
  const hide = getHideResolved();
  if (defs.length === 0)
    return <p class="views-empty">{t("views.labels.none", "No labels are defined.")}</p>;
  return (
    <div data-testid="labels-view">
      <div class="views-filters">
        <HideResolved label={t("views.hideResolved", "Hide resolved")} />
        <ResolvedSort />
      </div>
      {groups.map((g) => (
        <section class="views-group" key={g.name} data-testid="label-group" data-label={g.name}>
          <h3 class="views-group-title">
            <span class="views-dot" data-color={defs.find((d) => d.name === g.name)?.color} />[
            {g.name}]
            <span class="views-count">
              {t("views.counts", "{open} open, {done} resolved", {
                open: g.open.length,
                done: g.resolved.length,
              })}
            </span>
          </h3>
          {g.open.length + (hide ? 0 : g.resolved.length) === 0 ? (
            <p class="views-empty">{t("views.labels.unused", "Not used in any note.")}</p>
          ) : (
            <ul class="views-list">
              {g.open.map(({ note, hit }) => (
                <LabelRow
                  key={`${note.id}:${hit.index}`}
                  note={note}
                  hit={hit}
                  names={names}
                  run={run}
                />
              ))}
              {(hide ? [] : g.resolved).map(({ note, hit }) => (
                <LabelRow
                  key={`${note.id}:${hit.index}`}
                  note={note}
                  hit={hit}
                  names={names}
                  run={run}
                />
              ))}
            </ul>
          )}
        </section>
      ))}
    </div>
  );
}

function CheckRowView({
  note,
  hit,
  names,
  run,
}: {
  note: ScannedNote;
  hit: CheckHit;
  names: string[];
  run: (p: (text: string) => string | null, id: string) => void;
}) {
  return (
    <li class="views-row" data-testid="check-row" data-checked={hit.checked ? "true" : undefined}>
      <input
        type="checkbox"
        class="views-check"
        data-testid="check-toggle"
        checked={hit.checked}
        aria-label={hit.text}
        onChange={() => run((text) => planToggleCheck(text, hit, stampNow(), names), note.id)}
      />
      <span class="views-main">
        <Snippet text={hit.text} testid="check-text" />
        <NoteLink note={note} line={hit.line} />
      </span>
      <ResolvedAt at={hit.resolvedAt} />
    </li>
  );
}

function CheckboxesView({
  run,
}: {
  run: (p: (text: string) => string | null, id: string) => void;
}) {
  const { notes } = getRollup();
  const [noteId, setNoteId] = useState<string>("");
  const [label, setLabel] = useState<string>("");
  const defs = getLabelDefs();
  const { open, done } = filterChecks(
    notes,
    { noteId: noteId || null, label: label || null },
    getResolvedOrder(),
  );
  const hide = getHideResolved();
  const withChecks = notes.filter((n) => n.scan.checks.length > 0);
  return (
    <div data-testid="checkboxes-view">
      <div class="views-filters">
        <HideResolved label={t("views.hideResolved", "Hide resolved")} />
        <ResolvedSort />
        <label>
          {t("views.filter.note", "Note")}{" "}
          <select
            data-testid="check-filter-note"
            value={noteId}
            onChange={(e) => setNoteId(e.currentTarget.value)}
          >
            <option value="">{t("views.filter.all", "All")}</option>
            {withChecks.map((n) => (
              <option key={n.id} value={n.id}>
                {noteTitle(n)}
              </option>
            ))}
          </select>
        </label>
        <label>
          {t("views.filter.label", "Label")}{" "}
          <select
            data-testid="check-filter-label"
            value={label}
            onChange={(e) => setLabel(e.currentTarget.value)}
          >
            <option value="">{t("views.filter.all", "All")}</option>
            {defs.map((d) => (
              <option key={d.name} value={d.name}>
                [{d.name}]
              </option>
            ))}
          </select>
        </label>
      </div>
      <section class="views-group" data-testid="check-open">
        <h3 class="views-group-title">
          {t("views.checks.open", "Open")} <span class="views-count">{open.length}</span>
        </h3>
        <ul class="views-list">
          {open.map(({ note, hit }) => (
            <CheckRowView
              key={`${note.id}:${hit.index}`}
              note={note}
              hit={hit}
              names={defs.map((d) => d.name)}
              run={run}
            />
          ))}
        </ul>
      </section>
      {hide ? null : (
        <section class="views-group" data-testid="check-done">
          <h3 class="views-group-title">
            {t("views.checks.done", "Done")} <span class="views-count">{done.length}</span>
          </h3>
          <ul class="views-list">
            {done.map(({ note, hit }) => (
              <CheckRowView
                key={`${note.id}:${hit.index}`}
                note={note}
                hit={hit}
                names={defs.map((d) => d.name)}
                run={run}
              />
            ))}
          </ul>
        </section>
      )}
    </div>
  );
}

const BOTH = ["side", "pane"] as const;
registerView({
  id: "dashboard",
  title: () => t("views.dashboard", "Dashboard"),
  placement: BOTH,
  mount: () => <DashboardView />,
});
registerView({
  id: "labels",
  title: () => t("views.labels", "Labels"),
  placement: BOTH,
  rollup: true,
  waitForRollup: true,
  mount: ({ run }) => <LabelsView run={run} />,
});
registerView({
  id: "checkboxes",
  title: () => t("views.checkboxes", "Checkboxes"),
  placement: BOTH,
  rollup: true,
  waitForRollup: true,
  mount: ({ run }) => <CheckboxesView run={run} />,
});
registerView({
  id: "calendar",
  title: () => t("views.calendar", "Calendar"),
  placement: BOTH,
  rollup: true,
  mount: ({ run, report }) => <CalendarView run={run} report={report} />,
});
registerView({
  id: "due",
  title: () => t("views.due", "Due"),
  placement: BOTH,
  rollup: true,
  mount: ({ run }) => <DueView run={run} />,
});
registerView({
  id: "graph",
  title: () => t("views.graph", "Graph"),
  placement: BOTH,
  mount: () => <GraphView />,
});
registerView({
  id: "split",
  title: () => t("views.split", "Split"),
  placement: BOTH,
  mount: () => <SplitView />,
});
registerView({
  id: "recent",
  title: () => t("views.recent", "Recent"),
  placement: BOTH,
  mount: () => <RecentView />,
});
registerView({
  id: "links",
  title: () => t("views.links", "Links"),
  placement: BOTH,
  mount: () => <LinksView />,
});
registerView({
  id: "attachments",
  title: () => t("views.attachments", "Attachments"),
  placement: BOTH,
  mount: () => <AttachmentsView />,
});

const SPLITTER_STEP = 16;

/** Open view: a panel beside the editor or board (resizable), or expanded over the whole main pane. */
export function ViewsPane() {
  useLang();
  useTick(subscribeViews);
  useTick(subscribeRollup);
  useTick(subscribeHideResolved);
  useTick(subscribeLabels);
  const [msg, setMsg] = useState<string | null>(null);
  const boardAvailable = useBoardAvailable();
  const paneRef = useRef<HTMLElement>(null);
  const dragRef = useRef<{ x: number; w: number } | null>(null);
  const kind = getOpenView();
  const expanded = isViewExpanded();
  // The dashboard has its own navigation: while it fills the main pane, the app sidebar steps aside (views.css).
  const dashFull = kind === "dashboard" && expanded;
  useEffect(() => {
    if (!dashFull) return;
    const root = document.documentElement;
    root.dataset.dashFull = "true";
    return () => {
      delete root.dataset.dashFull;
    };
  }, [dashFull]);
  const def = kind === null ? undefined : getView(kind);
  if (kind === null || !def) return null;
  const maxWidth = (): number =>
    Math.max(VIEWS_WIDTH.min, (paneRef.current?.parentElement?.clientWidth ?? 1000) * 0.6);
  const resize = (w: number): void => setViewsWidth(Math.min(maxWidth(), w));

  const run = (plan: (text: string) => string | null, id: string): void => {
    void writeBack(noteWriteDeps, id, plan).then((r) => setMsg(messageFor(r)));
  };
  const { notes, pending, failed } = getRollup();
  const backNote = t("views.backToNote", "Back to note");
  const backBoard = t("cmd.view.backToBoard", "Back to board");
  const iconLabel = (text: string) => <span class="views-btn-label">{text}</span>;

  return (
    <>
      {!expanded && (
        <div
          class="views-splitter"
          role="separator"
          aria-orientation="vertical"
          aria-label={t("views.resize", "Resize view panel")}
          aria-valuemin={VIEWS_WIDTH.min}
          aria-valuenow={getViewsWidth()}
          tabIndex={0}
          data-testid="views-splitter"
          onPointerDown={(e) => {
            (e.currentTarget as HTMLElement).setPointerCapture(e.pointerId);
            dragRef.current = { x: e.clientX, w: getViewsWidth() };
            e.preventDefault();
          }}
          onPointerMove={(e) => {
            const d = dragRef.current;
            if (d) resize(d.w - (e.clientX - d.x));
          }}
          onPointerUp={() => (dragRef.current = null)}
          onPointerCancel={() => (dragRef.current = null)}
          onKeyDown={(e) => {
            const w = getViewsWidth();
            const next =
              e.key === "ArrowLeft"
                ? w + SPLITTER_STEP
                : e.key === "ArrowRight"
                  ? w - SPLITTER_STEP
                  : e.key === "Home"
                    ? VIEWS_WIDTH.min
                    : e.key === "End"
                      ? maxWidth()
                      : null;
            if (next === null) return;
            e.preventDefault();
            resize(next);
          }}
        />
      )}
      <section
        ref={paneRef}
        class={expanded ? "views-pane views-pane--full" : "views-pane views-pane--panel"}
        style={expanded ? undefined : { "--views-w": `${getViewsWidth()}px` }}
        data-testid="views-pane"
        data-expanded={expanded ? "true" : "false"}
        aria-label={def.title()}
        onKeyDown={(e) => {
          if (e.key !== "Escape" || isComposingKey(e)) return;
          if (kind === "dashboard" && getSelectedIds().length > 0) {
            clearSelection(); // decided by state, not focus: Escape clears the selection first
            return;
          }
          closeViews();
        }}
      >
        <header class="views-head">
          <h2
            class="views-title"
            data-testid="views-title"
            hidden={kind === "dashboard"} // the dashboard header shows the same title
          >
            {def.title()}
          </h2>
          <div class="views-actions">
            {expanded && (
              <>
                <button
                  type="button"
                  class="btn btn--ghost btn--sm views-btn"
                  data-testid="views-close"
                  aria-label={backNote}
                  title={backNote}
                  onClick={() => {
                    closeViews();
                    setBoardVisible(false);
                  }}
                >
                  <Icon name="pencil" size="sm" />
                  {iconLabel(backNote)}
                </button>
                {boardAvailable && (
                  <button
                    type="button"
                    class="btn btn--ghost btn--sm views-btn"
                    data-testid="views-back-board"
                    aria-label={backBoard}
                    title={backBoard}
                    onClick={() => {
                      closeViews();
                      setBoardVisible(true);
                    }}
                  >
                    <Icon name="board" size="sm" />
                    {iconLabel(backBoard)}
                  </button>
                )}
              </>
            )}
            <button
              type="button"
              class="btn btn--ghost btn--sm views-btn"
              data-testid={expanded ? "views-collapse" : "views-expand"}
              aria-label={expanded ? t("views.collapse", "Collapse") : t("views.expand", "Expand")}
              title={expanded ? t("views.collapse", "Collapse") : t("views.expand", "Expand")}
              onClick={() => setViewExpanded(!expanded)}
            >
              <span aria-hidden="true">{expanded ? "⤡" : "⤢"}</span>
              {iconLabel(expanded ? t("views.collapse", "Collapse") : t("views.expand", "Expand"))}
            </button>
            <IconButton
              icon="close"
              size="sm"
              label={t("views.close", "Close view")}
              data-testid="views-x"
              onClick={closeViews}
            />
          </div>
        </header>
        {failed > 0 && (
          <p class="views-warn" role="status" data-testid="views-unreadable">
            {t("views.unreadable", "Some notes could not be read ({count}). Trying again.", {
              count: failed,
            })}
          </p>
        )}
        <div class="views-status" role="status" data-testid="views-status">
          {msg}
        </div>
        <div class="views-body" data-kind={kind}>
          {def.waitForRollup && pending && notes.length === 0 ? (
            <p class="views-empty">{t("views.loading", "Reading notes...")}</p>
          ) : (
            def.mount({ run, report: (r) => setMsg(messageFor(r)) })
          )}
        </div>
      </section>
    </>
  );
}
