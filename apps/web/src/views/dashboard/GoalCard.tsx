// Weekly goal card in the sidebar footer: notes edited this week against a goal the user sets (per profile).
import { isComposingKey } from "../../ime-key";
import { useEffect, useRef, useState } from "preact/hooks";
import type { JSX } from "preact";
import { weekProgress } from "@postapad/core";
import { t, useLang } from "../../i18n";
import { getSettings, setSettings, subscribeSettings } from "../../settings";
import { allEntries, useNotesRevision } from "./notes-state";
import "./insights.css";

const MAX_GOAL = 10_000;

/** Parses the field: an integer 1..10 000, else null. */
export function parseGoal(text: string): number | null {
  const s = text.trim();
  if (!/^\d+$/.test(s)) return null;
  const n = Number(s);
  return n >= 1 && n <= MAX_GOAL ? n : null;
}

function GoalField(p: { initial: number | null; onDone: () => void }): JSX.Element {
  const [text, setText] = useState(p.initial === null ? "" : String(p.initial));
  const ref = useRef<HTMLInputElement>(null);
  useEffect(() => ref.current?.focus(), []);
  const bad = text !== "" && parseGoal(text) === null;
  return (
    <input
      ref={ref}
      class="dash-goal-field"
      data-testid="dash-goal-field"
      type="text"
      inputMode="numeric"
      autocomplete="off"
      aria-label={t("dash.goal.field", "Notes per week")}
      aria-invalid={bad ? "true" : undefined}
      placeholder={t("dash.goal.field", "Notes per week")}
      value={text}
      onInput={(e) => setText(e.currentTarget.value)}
      onBlur={p.onDone}
      onKeyDown={(e) => {
        if (isComposingKey(e)) return;
        if (e.key === "Enter") {
          const n = parseGoal(text);
          if (n === null) return;
          e.preventDefault();
          setSettings({ dashboardWeeklyGoal: n });
          p.onDone();
        } else if (e.key === "Escape") {
          e.preventDefault();
          e.stopPropagation(); // the view stays open
          p.onDone();
        }
      }}
    />
  );
}

export function GoalSlot(): JSX.Element | null {
  useLang();
  useNotesRevision();
  const [, bump] = useState(0);
  const [editing, setEditing] = useState(false);
  useEffect(() => subscribeSettings(() => bump((n) => n + 1)), []);
  const goal = getSettings().dashboardWeeklyGoal;
  const done = () => setEditing(false);
  if (goal === null) {
    return editing ? (
      <GoalField initial={null} onDone={done} />
    ) : (
      <button
        type="button"
        class="dash-nav-item dash-goal-set"
        data-testid="dash-goal-set"
        onClick={() => setEditing(true)}
      >
        {t("dash.goal.set", "Set a weekly goal")}
      </button>
    );
  }
  const wp = weekProgress(allEntries(), goal, { now: Date.now() });
  if (!wp) return null;
  const pct = Math.min(100, wp.percent);
  return (
    <div class="dash-goal" data-testid="dash-goal">
      <div class="dash-goal-head">
        <span>{t("dash.goal.title", "Notes edited this week")}</span>
        <span class="dash-goal-value" data-testid="dash-goal-value">
          {t("dash.goal.value", "{edited} / {goal}", { edited: wp.edited, goal: wp.goal })}
        </span>
      </div>
      <div
        class="dash-goal-bar"
        role="progressbar"
        aria-label={t("dash.goal.title", "Notes edited this week")}
        aria-valuemin={0}
        aria-valuemax={wp.goal}
        aria-valuenow={Math.min(wp.edited, wp.goal)}
      >
        <div class="dash-goal-fill" style={{ width: `${pct}%` }} />
      </div>
      <div class="dash-goal-caption">
        {t("dash.goal.caption", "{percent}% of this week's goal", { percent: wp.percent })}
      </div>
      {editing ? (
        <GoalField initial={goal} onDone={done} />
      ) : (
        <div class="dash-goal-actions">
          <button
            type="button"
            class="dash-goal-link"
            data-testid="dash-goal-edit"
            onClick={() => setEditing(true)}
          >
            {t("dash.goal.edit", "Change goal")}
          </button>
          <button
            type="button"
            class="dash-goal-link"
            data-testid="dash-goal-clear"
            onClick={() => setSettings({ dashboardWeeklyGoal: null })}
          >
            {t("dash.goal.clear", "Remove goal")}
          </button>
        </div>
      )}
    </div>
  );
}
