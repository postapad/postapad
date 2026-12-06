// Cross-note views (labels roll-up, checkbox roll-up). Rendered over the editor pane while a view is open.
import { useEffect, useState } from "preact/hooks";
import { t, useLang } from "../i18n";
import { getLabelDefs, subscribeLabels } from "../labels/store";
import { Icon } from "../icons/Icon";
import { IconButton } from "../icons/IconButton";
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
  getOpenView,
  getHideResolved,
  getResolvedOrder,
  setResolvedOrder,
  getRollup,
  noteWriteDeps,
  openView,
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
import { showSplit } from "./split/store";
import { selectedId } from "../notes/store";
import { writeBack, type WriteResult } from "./writeback";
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
        <span class="views-snippet" data-testid="label-snippet">
          {hit.snippet}
        </span>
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
        <span class="views-snippet" data-testid="check-text">
          {hit.text}
        </span>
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

export function ViewsPane() {
  useLang();
  useTick(subscribeViews);
  useTick(subscribeRollup);
  useTick(subscribeHideResolved);
  useTick(subscribeLabels);
  const [msg, setMsg] = useState<string | null>(null);
  const kind = getOpenView();
  if (kind === null) return null;

  const run = (plan: (text: string) => string | null, id: string): void => {
    void writeBack(noteWriteDeps, id, plan).then((r) => setMsg(messageFor(r)));
  };
  const { notes, pending, failed } = getRollup();

  return (
    <section
      class={kind === "attachments" ? "views-pane views-pane--side" : "views-pane"}
      data-testid="views-pane"
      aria-label={t("views.title", "Cross-note views")}
      onKeyDown={(e) => {
        if (e.key === "Escape" && !e.isComposing) closeViews();
      }}
    >
      <header class="views-head">
        <div class="views-tabs" role="group" aria-label={t("views.title", "Cross-note views")}>
          <button
            type="button"
            class="view-tab"
            data-testid="views-tab-labels"
            aria-pressed={kind === "labels"}
            onClick={() => openView("labels")}
          >
            {t("views.labels", "Labels")}
          </button>
          <button
            type="button"
            class="view-tab"
            data-testid="views-tab-checkboxes"
            aria-pressed={kind === "checkboxes"}
            onClick={() => openView("checkboxes")}
          >
            {t("views.checkboxes", "Checkboxes")}
          </button>
          <button
            type="button"
            class="view-tab"
            data-testid="views-tab-calendar"
            aria-pressed={kind === "calendar"}
            onClick={() => openView("calendar")}
          >
            {t("views.calendar", "Calendar")}
          </button>
          <button
            type="button"
            class="view-tab"
            data-testid="views-tab-due"
            aria-pressed={kind === "due"}
            onClick={() => openView("due")}
          >
            {t("views.due", "Due")}
          </button>
          <button
            type="button"
            class="view-tab"
            data-testid="views-tab-graph"
            aria-pressed={kind === "graph"}
            onClick={() => openView("graph")}
          >
            {t("views.graph", "Graph")}
          </button>
          <button
            type="button"
            class="view-tab"
            data-testid="views-tab-split"
            aria-pressed={kind === "split"}
            onClick={() => {
              void showSplit(selectedId());
              openView("split");
            }}
          >
            {t("views.split", "Split")}
          </button>
          <button
            type="button"
            class="view-tab"
            data-testid="views-tab-recent"
            aria-pressed={kind === "recent"}
            onClick={() => openView("recent")}
          >
            {t("views.recent", "Recent")}
          </button>
          <button
            type="button"
            class="view-tab"
            data-testid="views-tab-links"
            aria-pressed={kind === "links"}
            onClick={() => openView("links")}
          >
            {t("views.links", "Links")}
          </button>
          <button
            type="button"
            class="view-tab"
            data-testid="views-tab-attachments"
            aria-pressed={kind === "attachments"}
            onClick={() => openView("attachments")}
          >
            {t("views.attachments", "Attachments")}
          </button>
        </div>
        <IconButton
          icon="close"
          class="views-close"
          label={t("views.close", "Close view")}
          data-testid="views-close"
          onClick={closeViews}
        />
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
      <div class="views-body">
        {kind === "attachments" ? (
          <AttachmentsView />
        ) : kind === "graph" ? (
          <GraphView />
        ) : kind === "split" ? (
          <SplitView />
        ) : kind === "calendar" ? (
          <CalendarView run={run} report={(r) => setMsg(messageFor(r))} />
        ) : kind === "due" ? (
          <DueView run={run} />
        ) : kind === "recent" ? (
          <RecentView />
        ) : kind === "links" ? (
          <LinksView />
        ) : pending && notes.length === 0 ? (
          <p class="views-empty">{t("views.loading", "Reading notes...")}</p>
        ) : kind === "labels" ? (
          <LabelsView run={run} />
        ) : (
          <CheckboxesView run={run} />
        )}
      </div>
    </section>
  );
}
