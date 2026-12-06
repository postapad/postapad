// Edits (sparkline) column: the number of edits in the last EDIT_DAYS days, with a 7-day line beside it.
import { useEffect, useState } from "preact/hooks";
import type { JSX } from "preact";
import { EDIT_DAYS } from "@postapad/core";
import { t, useLang } from "../../i18n";
import type { NoteEntry } from "../../notes/model";
import { Sparkline } from "./Sparkline";
import { cachedEdits, editsVisible, requestEdits, useEditsVisible } from "./edits";
import "./insights.css";

export { useEditsVisible };

export function EditsHeader(): JSX.Element | null {
  useLang();
  if (!useEditsVisible()) return null;
  return (
    <div class="dash-cell dash-head-cell dash-col-edits" role="columnheader">
      {t("dash.col.edits", "Edits")}
    </div>
  );
}

type Load = { state: "loading" } | { state: "failed" } | { state: "ok"; series: readonly number[] };

export function EditsCell(p: { entry: NoteEntry }): JSX.Element | null {
  useLang();
  const visible = useEditsVisible();
  const { id, rev } = p.entry;
  const [load, setLoad] = useState<Load>(() => {
    const hit = cachedEdits(id, rev);
    return hit ? { state: "ok", series: hit } : { state: "loading" };
  });
  useEffect(() => {
    if (!editsVisible()) return;
    const hit = cachedEdits(id, rev);
    if (hit) {
      setLoad({ state: "ok", series: hit });
      return;
    }
    setLoad({ state: "loading" });
    return requestEdits(id, rev, (s) =>
      setLoad(s ? { state: "ok", series: s } : { state: "failed" }),
    );
  }, [id, rev, visible]);
  if (!visible) return null;
  if (load.state !== "ok") {
    return (
      <div class="dash-cell dash-col-edits" role="cell" data-testid="dash-edits">
        <span class="dash-edits-none">{load.state === "failed" ? "—" : ""}</span>
      </div>
    );
  }
  const total = load.series.reduce((a, n) => a + n, 0);
  return (
    <div
      class="dash-cell dash-col-edits"
      role="cell"
      data-testid="dash-edits"
      data-edits={total}
      aria-label={t("dash.edits.aria", "{count} edits in the last {days} days", {
        count: total,
        days: EDIT_DAYS,
      })}
    >
      <Sparkline values={load.series} />
      <span class="dash-edits-n">{total}</span>
    </div>
  );
}
