// The debug log window (`?view=debug`): a live list of what every window of the session recorded, with a level filter,
// category filter, text search, pause, clear, copy and export (.jsonl). It reads the log of this page and of the other
// windows (BroadcastChannel); it records nothing about itself except errors, and sends nothing anywhere.
import { render } from "preact";
import { useEffect, useRef, useState } from "preact/hooks";
import { downloadBytes } from "../io/download";
import { registerBuiltinCommands } from "../commands/builtin";
import { installShortcutLayer } from "../commands/listener";
import { reportBooted } from "../desktop/update";
import { t, useLang } from "../i18n";
import { getPlatform } from "../platform";
import { startSettingsEffects } from "../settings";
import { clearLog, entrySeq, getEntries, getLogLevel, startReceiving, subscribeLog } from "./log";
import {
  LEVELS,
  entryMatches,
  normalizeQuery,
  formatEntry,
  formatTime,
  isLevel,
  toJsonl,
  type Level,
  type LogEntry,
} from "./log-core";
import { levelName } from "./level-names";
import "../windows/windows.css";
import "./debug-window.css";

/** Rows drawn at most (the newest); the buffer itself keeps more for export. */
const MAX_ROWS = 2000;

function useLogEntries(paused: boolean): LogEntry[] {
  const [, bump] = useState(0);
  const frozen = useRef<LogEntry[] | null>(null);
  useEffect(() => {
    let queued = false;
    // One redraw per animation frame however many entries arrive; the log itself never waits for it.
    return subscribeLog(() => {
      if (queued) return;
      queued = true;
      requestAnimationFrame(() => {
        queued = false;
        bump((n) => n + 1);
      });
    });
  }, []);
  if (paused) frozen.current ??= getEntries();
  else frozen.current = null;
  return frozen.current ?? getEntries();
}

interface FilterCache {
  level: Level;
  hidden: ReadonlySet<string>;
  q: string;
  /** Seq of the newest entry already looked at. */
  last: number;
  shown: LogEntry[];
  cats: Set<string>;
}

/** The filtered list and the category set, extended with the new entries only (the buffer only appends and drops its oldest). */
function useFiltered(all: LogEntry[], level: Level, hidden: ReadonlySet<string>, text: string) {
  const cache = useRef<FilterCache | null>(null);
  const q = normalizeQuery(text);
  let c = cache.current;
  if (c?.level !== level || c.hidden !== hidden || c.q !== q || all.length === 0) {
    c = { level, hidden, q, last: 0, shown: [], cats: new Set() };
  }
  const filter = { level, hiddenCats: hidden };
  let from = all.length;
  while (from > 0 && entrySeq(all[from - 1]!) > c.last) from--;
  for (const e of all.slice(from)) {
    c.cats.add(e.cat);
    if (entryMatches(e, filter, q)) c.shown.push(e);
  }
  const newest = all.at(-1);
  if (newest && all[0]) {
    c.last = Math.max(c.last, entrySeq(newest));
    // Entries the ring has dropped leave the list too.
    const oldest = entrySeq(all[0]);
    let drop = 0;
    while (drop < c.shown.length && entrySeq(c.shown[drop]!) < oldest) drop++;
    if (drop) c.shown.splice(0, drop);
  }
  cache.current = c;
  return c;
}

export function DebugWindow() {
  useLang();
  const [level, setLevel] = useState<Level>("trace");
  const [hidden, setHidden] = useState<ReadonlySet<string>>(new Set());
  const [text, setText] = useState("");
  const [paused, setPaused] = useState(false);
  const [note, setNote] = useState("");
  const listRef = useRef<HTMLDivElement>(null);
  const stick = useRef(true);
  const all = useLogEntries(paused);
  useEffect(() => {
    document.title = t("debug.title", "Debug log");
  });
  const filtered = useFiltered(all, level, hidden, text);
  const cats = [...filtered.cats].sort();
  const shown = filtered.shown;
  const rows = shown.slice(-MAX_ROWS);
  useEffect(() => {
    const el = listRef.current;
    if (el && stick.current && !paused) el.scrollTop = el.scrollHeight;
  });
  const flash = (s: string): void => setNote(s);

  return (
    <div class="pane-window debug-window" data-testid="debug-window">
      <header class="win-bar" data-testid="win-bar">
        <h1 class="win-title" data-testid="win-title">
          {t("debug.title", "Debug log")}
        </h1>
        <span class="debug-count" data-testid="debug-count">
          {t("debug.count", "{shown} of {all} entries", { shown: shown.length, all: all.length })}
        </span>
      </header>
      <div class="debug-tools" role="toolbar" aria-label={t("debug.tools", "Log controls")}>
        <label>
          {t("debug.level", "Level")}{" "}
          <select
            data-testid="debug-level"
            value={level}
            onChange={(e) => {
              const v = e.currentTarget.value;
              if (isLevel(v)) setLevel(v);
            }}
          >
            {LEVELS.map((l) => (
              <option key={l} value={l}>
                {levelName(l)}
              </option>
            ))}
          </select>
        </label>
        <details class="debug-cats">
          <summary data-testid="debug-cats">{t("debug.categories", "Categories")}</summary>
          <div class="debug-cats-list">
            {cats.map((c) => (
              <label key={c}>
                <input
                  type="checkbox"
                  data-testid={`debug-cat-${c}`}
                  checked={!hidden.has(c)}
                  onChange={(e) => {
                    const next = new Set(hidden);
                    if (e.currentTarget.checked) next.delete(c);
                    else next.add(c);
                    setHidden(next);
                  }}
                />{" "}
                {c}
              </label>
            ))}
          </div>
        </details>
        <input
          type="search"
          data-testid="debug-search"
          placeholder={t("debug.search", "Search the log")}
          aria-label={t("debug.search", "Search the log")}
          value={text}
          onInput={(e) => setText(e.currentTarget.value)}
        />
        <button
          type="button"
          class="btn btn--sm"
          data-testid="debug-pause"
          aria-pressed={paused}
          onClick={() => setPaused(!paused)}
        >
          {paused ? t("debug.resume", "Resume") : t("debug.pause", "Pause")}
        </button>
        <button
          type="button"
          class="btn btn--sm"
          data-testid="debug-clear"
          onClick={() => {
            clearLog();
            setNote("");
          }}
        >
          {t("debug.clear", "Clear")}
        </button>
        <button
          type="button"
          class="btn btn--sm"
          data-testid="debug-copy"
          onClick={() => {
            const body = shown.map(formatEntry).join("\n");
            navigator.clipboard.writeText(body).then(
              () => flash(t("debug.copied", "Copied {n} entries.", { n: shown.length })),
              () => flash(t("debug.copyFailed", "Could not copy.")),
            );
          }}
        >
          {t("debug.copy", "Copy")}
        </button>
        <button
          type="button"
          class="btn btn--sm"
          data-testid="debug-export"
          onClick={() => {
            const stamp = new Date().toISOString().replace(/[:.]/g, "-");
            downloadBytes(
              `postapad-debug-${stamp}.jsonl`,
              new TextEncoder().encode(toJsonl(shown)),
              "application/x-ndjson",
            );
            flash(t("debug.exported", "Exported {n} entries.", { n: shown.length }));
          }}
        >
          {t("debug.export", "Export .jsonl")}
        </button>
        <span role="status" class="debug-note" data-testid="debug-note">
          {note}
        </span>
      </div>
      <div
        class="debug-list"
        data-testid="debug-list"
        ref={listRef}
        role="log"
        aria-label={t("debug.title", "Debug log")}
        onScroll={(e) => {
          const el = e.currentTarget;
          stick.current = el.scrollHeight - el.scrollTop - el.clientHeight < 24;
        }}
      >
        {rows.map((e) => (
          <div key={entrySeq(e)} class={`debug-row debug-${e.level}`} data-testid="debug-row">
            <span class="debug-time">{formatTime(e.t)}</span>
            <span class="debug-lvl">{e.level}</span>
            <span class="debug-cat">{e.cat}</span>
            <span class="debug-msg">{e.msg}</span>
            {e.data && <span class="debug-data">{JSON.stringify(e.data)}</span>}
          </div>
        ))}
      </div>
      <p class="debug-foot">
        {t(
          "debug.foot",
          "Kept in memory only, never sent anywhere. Recording level on this device: {level} (change it in Settings > Advanced). Typed text, notes and keys are never recorded.",
          { level: getLogLevel() },
        )}
      </p>
    </div>
  );
}

/** Entry of the debug window: settings effects (theme, language), the shortcut layer and the live list. */
export function startDebugWindow(root: HTMLElement): void {
  startSettingsEffects();
  registerBuiltinCommands();
  installShortcutLayer();
  startReceiving();
  render(<DebugWindow />, root);
  reportBooted(getPlatform().desktop);
}
