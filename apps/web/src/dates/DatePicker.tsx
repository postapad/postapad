// The date picker: one modal dialog for "Set due date…", "Set start date…" and clicking a date chip. Quick
// choices (today, tomorrow, next week), a date field, an optional time of day, and Clear. A date alone is a whole
// day in the reader's time zone; with a time it is an instant (docs/FORMAT.md 6.7).
import { useEffect, useRef, useState } from "preact/hooks";
import { addDays, dayKey, instantOf } from "@postapad/core";
import { t, useLang } from "../i18n";
import { showToast } from "../shell/toast";
import { applyDate, currentTime, pickedTime, type ApplyResult } from "./apply";
import {
  closeDatePicker,
  getPickerTarget,
  subscribePicker,
  takeAfterClose,
  type PickerTarget,
} from "./picker-store";
import "./dates.css";

function useTarget(): PickerTarget | null {
  const [, set] = useState(0);
  useEffect(() => {
    const off = subscribePicker(() => set((n) => n + 1));
    set((n) => n + 1);
    return off;
  }, []);
  return getPickerTarget();
}

const titleOf = (tg: PickerTarget): string =>
  tg.scope === "note"
    ? tg.kind === "due"
      ? t("dates.picker.noteDue", "Due date of this note")
      : t("dates.picker.noteStart", "Start date of this note")
    : tg.kind === "due"
      ? t("dates.picker.lineDue", "Due date of this line")
      : t("dates.picker.lineStart", "Start date of this line");

const pad = (n: number): string => String(n).padStart(2, "0");

/** Today's day on this device. */
const today = (): string => dayKey(Date.now());

function Body({ target }: { target: PickerTarget }) {
  useLang();
  const existing = currentTime(target);
  const parts = ((): { day: string; clock: string } => {
    if (!existing) return { day: "", clock: "" };
    const ms = instantOf(existing);
    if (ms === null) return { day: existing, clock: "" };
    const d = new Date(ms);
    return { day: dayKey(ms), clock: `${pad(d.getHours())}:${pad(d.getMinutes())}` };
  })();
  const [day, setDay] = useState(parts.day);
  const [clock, setClock] = useState(parts.clock);
  const [busy, setBusy] = useState(false);

  const save = (time: string | null): void => {
    setBusy(true);
    closeDatePicker(async () => {
      const r: ApplyResult = await applyDate(target, time);
      if (r === "nothing")
        showToast(t("dates.picker.nothing", "The date was not changed on this line."));
      else if (r === "failed") showToast(t("dates.picker.failed", "The date could not be saved."));
    });
  };
  const quick = (offset: number): void => {
    const picked = pickedTime(addDays(today(), offset), clock);
    if (picked) save(picked);
  };
  const picked = day === "" ? null : pickedTime(day, clock);

  return (
    <div class="dialog-body date-picker">
      <h2 id="date-picker-title">{titleOf(target)}</h2>
      <div class="date-quick" role="group" aria-label={t("dates.picker.quick", "Quick choices")}>
        <button type="button" data-testid="date-today" disabled={busy} onClick={() => quick(0)}>
          {t("dates.picker.today", "Today")}
        </button>
        <button type="button" data-testid="date-tomorrow" disabled={busy} onClick={() => quick(1)}>
          {t("dates.picker.tomorrow", "Tomorrow")}
        </button>
        <button type="button" data-testid="date-nextweek" disabled={busy} onClick={() => quick(7)}>
          {t("dates.picker.nextWeek", "Next week")}
        </button>
      </div>
      <div class="date-fields">
        <label>
          {t("dates.picker.date", "Date")}{" "}
          <input
            type="date"
            data-testid="date-input"
            value={day}
            onInput={(e) => setDay(e.currentTarget.value)}
          />
        </label>
        <label>
          {t("dates.picker.time", "Time (optional)")}{" "}
          <input
            type="time"
            data-testid="time-input"
            value={clock}
            onInput={(e) => setClock(e.currentTarget.value)}
          />
        </label>
      </div>
      <div class="dialog-actions date-actions">
        <button
          type="button"
          data-testid="date-clear"
          disabled={busy || existing === null}
          onClick={() => save(null)}
        >
          {t("dates.picker.clear", "Clear")}
        </button>
        <button type="button" data-testid="date-cancel" onClick={() => closeDatePicker()}>
          {t("dialog.cancel", "Cancel")}
        </button>
        <button
          type="button"
          class="primary"
          data-testid="date-set"
          disabled={busy || picked === null}
          onClick={() => picked && save(picked)}
        >
          {t("dates.picker.set", "Set")}
        </button>
      </div>
    </div>
  );
}

export function DatePicker() {
  const target = useTarget();
  const ref = useRef<HTMLDialogElement>(null);
  useEffect(() => {
    const el = ref.current;
    if (!el) return;
    if (target && !el.open) el.showModal();
    if (!target && el.open) el.close();
    if (!target) {
      const next = takeAfterClose();
      if (next) void next();
    }
  }, [target]);
  return (
    <dialog
      ref={ref}
      class="dialog"
      data-testid="date-picker"
      aria-labelledby="date-picker-title"
      onClose={() => closeDatePicker()}
    >
      {target && <Body target={target} />}
    </dialog>
  );
}
