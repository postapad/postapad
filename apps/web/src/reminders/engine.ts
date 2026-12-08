// Reminders, device part (opt-in, local only, no push server). One leader window (a Web Lock) keeps the note
// index current, holds one timer for the next reminder and shows what came due; the other windows do nothing.
// The timer only fires reminders: it never orders data operations. What was shown is kept in this
// device's localStorage, never in notes. Reminders that came due while Postapad was closed are shown once, as one
// summary, when the index is first complete after start.
import { getSettings, subscribeSettings } from "../settings";
import { holdRollup, getRollup, subscribeRollup } from "../views/store";
import { buildEntries } from "../views/calendar/model";
import { getNotesState } from "../notes/store";
import { names } from "../profiles/active";
import { optionalGlobal } from "../optional-env";
import { showToast } from "../shell/toast";
import { t } from "../i18n";
import {
  afterPass,
  dueNow,
  nextFire,
  parseState,
  remindersOf,
  type Reminder,
  type ReminderState,
} from "./plan";
import { deliver } from "./notify";

/** A timer never waits longer than this, so a sleeping machine or a throttled tab is caught up soon after. */
const MAX_WAIT_MS = 3_600_000;
/** Items that came due this long before the pass count as missed while closed. */
const MISSED_AFTER_MS = 90_000;

function readState(): ReminderState {
  try {
    return parseState(optionalGlobal.localStorage?.getItem(names().remindersState) ?? null);
  } catch {
    return parseState(null);
  }
}
function writeState(s: ReminderState): void {
  try {
    optionalGlobal.localStorage?.setItem(names().remindersState, JSON.stringify(s));
  } catch {
    // storage unavailable: the state lasts until reload
  }
}
function clearState(): void {
  try {
    optionalGlobal.localStorage?.removeItem(names().remindersState);
  } catch {
    // nothing to clear
  }
}

let started = false;
let lead: (() => void) | null = null;
let stopLead: (() => void) | null = null;
let timer: ReturnType<typeof setTimeout> | null = null;
let startupDone = false;

function disarm(): void {
  if (timer !== null) clearTimeout(timer);
  timer = null;
}

/** One pass: show what is due, remember it, set the timer for the next one. */
function pass(): void {
  disarm();
  if (!getSettings().reminders || stopLead === null) return;
  const snap = getRollup();
  // The index is still being read, or the notes list is not loaded yet (an empty index then would count as complete
  // and skip what came due while closed); the next change of it runs a pass.
  if (snap.pending || !getNotesState().ready) return;
  const now = Date.now();
  const rs = remindersOf(
    buildEntries(
      snap.notes.filter((n) => n.archived !== true),
      { now },
      { showDone: false },
    ),
  );
  let state = readState();
  if (state.checkedAt === null) state = { ...state, checkedAt: now };
  const fire = dueNow(rs, state, now);
  const missed = !startupDone && fire.some((r) => now - r.at > MISSED_AFTER_MS);
  startupDone = true;
  if (fire.length > 0) show(fire, missed);
  state = afterPass(state, fire, now);
  writeState(state);
  const next = nextFire(rs, state, now);
  if (next !== null) timer = setTimeout(pass, Math.max(50, Math.min(next - now, MAX_WAIT_MS)));
}

function show(fire: readonly Reminder[], missed: boolean): void {
  const withText = getSettings().reminderShowText;
  if (fire.length > 3 || (missed && fire.length > 1)) {
    const body = t("reminders.summary", "{n} reminders came due", { n: fire.length });
    void deliver(
      { tag: names().remindersTag, title: t("reminders.title", "Reminder"), body },
      showToast,
    );
    return;
  }
  for (const r of fire) {
    const text = r.entry.text !== "" ? r.entry.text : r.entry.noteTitle;
    const body = withText && text !== "" ? text : t("reminders.hidden", "Something is due");
    void deliver(
      { tag: `postapad-${r.key}`, title: t("reminders.title", "Reminder"), body },
      showToast,
    );
  }
}

const doc = (): Document | undefined => (typeof document === "undefined" ? undefined : document);

function onVisible(): void {
  if (doc()?.visibilityState === "visible") pass();
}

/** Becomes the scheduling window: holds the index and listens for changes (the caller runs the first pass). */
function becomeLeader(): () => void {
  const release = holdRollup();
  const off = subscribeRollup(pass);
  doc()?.addEventListener("visibilitychange", onVisible);
  optionalGlobal.addEventListener?.("focus", onVisible);
  startupDone = false;
  return () => {
    off();
    release();
    doc()?.removeEventListener("visibilitychange", onVisible);
    globalThis.removeEventListener("focus", onVisible);
    disarm();
  };
}

function enable(): void {
  if (stopLead !== null || lead !== null) return;
  const locks = optionalGlobal.navigator?.locks;
  let cancelled = false;
  let free: () => void = () => undefined;
  lead = () => {
    cancelled = true;
    free();
  };
  const run = async (): Promise<void> => {
    if (cancelled) return;
    const stop = becomeLeader();
    stopLead = stop;
    pass(); // after stopLead is set: a pass does nothing for a window that is not the leader yet
    await new Promise<void>((resolve) => {
      free = resolve;
    });
    stop();
    stopLead = null;
  };
  // Without Web Locks (a very old browser) every window would schedule; reminders then use the tag to dedupe.
  if (locks) void locks.request(names().remindersLock, run);
  else void run();
}

function disable(): void {
  lead?.();
  lead = null;
  disarm();
  clearState();
}

/** Starts watching the setting: reminders run only while it is on, and nothing is read or scheduled while off. */
export function startReminders(): void {
  if (started) return;
  started = true;
  let on = false;
  const apply = (): void => {
    const next = getSettings().reminders;
    if (next === on) return;
    on = next;
    if (on) enable();
    else disable();
  };
  subscribeSettings(apply);
  apply();
}
