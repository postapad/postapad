// The debug log of this window: a ring buffer, the level setting, and a live link to the session's other windows over
// the BroadcastChannel `postapad:debug`. Entries stay in memory (and in the debug window); nothing is stored or sent.
import {
  BUFFER_SIZE,
  DEFAULT_LEVEL,
  RingBuffer,
  levelEnabled,
  normalizeLevel,
  parseEntry,
  cleanString,
  redactData,
  type Level,
  type LogEntry,
} from "./log-core";

export const DEBUG_LEVEL_KEY = "postapad:debug-level";
export const DEBUG_CHANNEL = "postapad:debug";
/** Entries sent to a debug window that opens late. */
const SNAPSHOT_SIZE = 5000;

type ChannelMsg =
  | { type: "entry"; entry: LogEntry }
  | { type: "hello"; from: string }
  | { type: "snapshot"; to: string; entries: LogEntry[] };

const windowId = (): string => {
  try {
    return Array.from(crypto.getRandomValues(new Uint8Array(4)), (b) =>
      b.toString(16).padStart(2, "0"),
    ).join("");
  } catch {
    return "w0000000";
  }
};
export const WINDOW_ID = windowId();

let buffer = new RingBuffer<LogEntry>(BUFFER_SIZE);
let level: Level | null = null;
let channel: BroadcastChannel | null = null;
let channelTried = false;
let seen = 0;
const listeners = new Set<() => void>();
/** True in the debug window: it receives every window's entries and never posts its own. */
let receiver = false;
let version = 0;

function readLevel(): Level {
  try {
    return normalizeLevel(globalThis.localStorage.getItem(DEBUG_LEVEL_KEY));
  } catch {
    return DEFAULT_LEVEL;
  }
}

export function getLogLevel(): Level {
  level ??= readLevel();
  return level;
}

export function setLogLevel(next: Level): void {
  level = next;
  try {
    globalThis.localStorage.setItem(DEBUG_LEVEL_KEY, next);
  } catch {
    /* storage unavailable: the level stays for this page */
  }
  levelChanged();
  record("info", "settings", "debug log level", { level: next });
}

/** Another window changed the level: follow it. */
export function followLevel(stored: string | null): void {
  level = normalizeLevel(stored);
  levelChanged();
}

const levelListeners = new Set<(next: Level) => void>();

/** Calls `fn` after every change of the level (own or from another window). Returns the unsubscribe. */
export function onLevelChange(fn: (next: Level) => void): () => void {
  levelListeners.add(fn);
  return () => levelListeners.delete(fn);
}

function levelChanged(): void {
  const next = getLogLevel();
  levelListeners.forEach((fn) => fn(next));
}

const notify = (): void => {
  version++;
  listeners.forEach((fn) => fn());
};

function ensureChannel(): BroadcastChannel | null {
  if (channelTried) return channel;
  channelTried = true;
  try {
    channel = new BroadcastChannel(DEBUG_CHANNEL);
    channel.onmessage = (ev: MessageEvent) => {
      const m = ev.data as ChannelMsg | null;
      if (!m || typeof m !== "object") return;
      if (m.type === "entry") {
        if (!receiver) return;
        const e = parseEntry(m.entry);
        if (e) add(e);
      } else if (m.type === "hello") {
        if (receiver || m.from === WINDOW_ID) return;
        channel?.postMessage({
          type: "snapshot",
          to: m.from,
          entries: buffer.toArray().slice(-SNAPSHOT_SIZE),
        } satisfies ChannelMsg);
      } else if (m.to === WINDOW_ID && receiver) {
        for (const x of m.entries) {
          const e = parseEntry(x);
          if (e) add(e);
        }
      }
    };
  } catch {
    channel = null;
  }
  return channel;
}

const seqs = new WeakMap<LogEntry, number>();
let nextSeq = 0;

/** Position of an entry in the order it was added to this window's buffer (never reused; 0 = not added here). */
export const entrySeq = (e: LogEntry): number => seqs.get(e) ?? 0;

function add(e: LogEntry): void {
  seqs.set(e, ++nextSeq);
  buffer.push(e);
  seen++;
  if (listeners.size) notify();
}

/** Records an entry when `lvl` is enabled. Data is redacted here, once, before it is kept or sent. */
// What a debug window opened from this one reads at start (see startReceiving).
(globalThis as { __postapadDebugEntries?: () => LogEntry[] }).__postapadDebugEntries = () =>
  receiver ? [] : buffer.toArray().slice(-SNAPSHOT_SIZE);

export function record(lvl: Level, cat: string, msg: string, data?: Record<string, unknown>): void {
  if (!levelEnabled(lvl, getLogLevel())) return;
  const clean = data ? (redactData(data) as Record<string, unknown>) : undefined;
  const e: LogEntry = {
    t: Date.now(),
    level: lvl,
    cat,
    msg: cleanString(msg).slice(0, 300),
    w: WINDOW_ID,
    ...(clean ? { data: clean } : {}),
  };
  add(e);
  if (!receiver) {
    try {
      ensureChannel()?.postMessage({ type: "entry", entry: e } satisfies ChannelMsg);
    } catch {
      /* an entry that cannot be cloned is only kept here */
    }
  }
}

export const log = {
  error: (cat: string, msg: string, data?: Record<string, unknown>): void =>
    record("error", cat, msg, data),
  warn: (cat: string, msg: string, data?: Record<string, unknown>): void =>
    record("warn", cat, msg, data),
  info: (cat: string, msg: string, data?: Record<string, unknown>): void =>
    record("info", cat, msg, data),
  debug: (cat: string, msg: string, data?: Record<string, unknown>): void =>
    record("debug", cat, msg, data),
  trace: (cat: string, msg: string, data?: Record<string, unknown>): void =>
    record("trace", cat, msg, data),
};

export const getEntries = (): LogEntry[] => buffer.toArray();
export const logVersion = (): number => version;
export const totalSeen = (): number => seen;

export function clearLog(): void {
  buffer.clear();
  notify();
}

export function subscribeLog(fn: () => void): () => void {
  listeners.add(fn);
  return () => listeners.delete(fn);
}

/** The debug window: also takes the other windows' entries, and asks them for what they have already recorded. */
export function startReceiving(): void {
  receiver = true;
  // The window that opened this one hands over its entries directly: a broadcast sent right after the channel
  // is created can be dropped by WebKit, which left the debug window empty.
  try {
    const read = (globalThis.opener as { __postapadDebugEntries?: () => unknown[] } | null)
      ?.__postapadDebugEntries;
    if (typeof read === "function") {
      for (const x of read()) {
        const e = parseEntry(x);
        if (e) add(e);
      }
      ensureChannel();
      return;
    }
  } catch {
    /* no readable opener: ask over the channel */
  }
  ensureChannel()?.postMessage({ type: "hello", from: WINDOW_ID } satisfies ChannelMsg);
}

/** Test hook: a fresh buffer and no cached level. */
export function resetLogForTests(size = BUFFER_SIZE): void {
  buffer = new RingBuffer<LogEntry>(size);
  level = null;
  seen = 0;
  receiver = false;
  listeners.clear();
}
