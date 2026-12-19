// Pure part of the debug log (DOM-free, unit-tested): levels, the entry shape, the ring buffer, redaction of what
// call sites hand in, key classes, target descriptors and the filters of the debug window. Nothing here reads or sends
// anything: the log lives in memory and in the debug window only.

export const LEVELS = ["error", "warn", "info", "debug", "trace"] as const;
export type Level = (typeof LEVELS)[number];
export const DEFAULT_LEVEL: Level = "info";
/** Entries kept per window. */
export const BUFFER_SIZE = 20_000;

export const isLevel = (v: unknown): v is Level =>
  typeof v === "string" && (LEVELS as readonly string[]).includes(v);
const rank = (l: Level): number => LEVELS.indexOf(l);

/** Whether an entry of `level` is recorded when the setting is `min` (trace records everything). */
export const levelEnabled = (level: Level, min: Level): boolean => rank(level) <= rank(min);

export interface LogEntry {
  /** Milliseconds since the epoch. */
  t: number;
  level: Level;
  /** Category, e.g. "ui.click", "command", "plugin". */
  cat: string;
  msg: string;
  data?: Record<string, unknown>;
  /** The window that wrote it (a short random id), set by the logger. */
  w?: string;
}

/** A fixed-size ring: the oldest entry makes room for the newest. */
export class RingBuffer<T> {
  private items: (T | undefined)[];
  private start = 0;
  private count = 0;
  constructor(readonly capacity: number) {
    this.items = new Array<T | undefined>(capacity);
  }
  get size(): number {
    return this.count;
  }
  push(v: T): void {
    if (this.count < this.capacity) {
      this.items[(this.start + this.count) % this.capacity] = v;
      this.count++;
    } else {
      this.items[this.start] = v;
      this.start = (this.start + 1) % this.capacity;
    }
  }
  /** Oldest first. */
  toArray(): T[] {
    const out: T[] = [];
    for (let i = 0; i < this.count; i++)
      out.push(this.items[(this.start + i) % this.capacity] as T);
    return out;
  }
  clear(): void {
    this.items = new Array<T | undefined>(this.capacity);
    this.start = 0;
    this.count = 0;
  }
}

// ---------- redaction ----------

/** Keys whose value is a secret: never logged. */
const SECRET_KEY =
  /(api[-_]?key|secret|token|passw|passphrase|authorization|cookie|credential|private)/i;
/** Keys that hold what the user wrote: only the length is logged. */
const CONTENT_KEY = /^(text|content|body|markdown|html|doc|note|title|query|search|draft|prompt)$/i;
const MAX_STRING = 200;
const MAX_DEPTH = 4;
const MAX_KEYS = 40;
const MAX_ITEMS = 20;

/** What the log says about a file or path: its extension and name length, never the name (files are named by title). */
export function fileSummary(path: string): string {
  const base = baseName(path);
  const dot = base.lastIndexOf(".");
  const ext = dot > 0 && base.length - dot <= 12 ? base.slice(dot) : "";
  return `[file:${ext} len=${String(base.length)}]`;
}

/** What an error is, without its text: its class name and, when it has one, a short code (kind, code). */
export function errorClass(e: unknown): string {
  if (!(e instanceof Error)) return typeof e === "string" ? "string" : typeof e;
  const r = e as Error & { kind?: unknown; code?: unknown };
  const code = [r.kind, r.code].find(
    (v): v is string => typeof v === "string" && /^[\w.:-]{1,40}$/.test(v),
  );
  return code ? `${e.name}:${code}` : e.name;
}

/** The frames of a stack as file:line only (no function names, no message, no directories). */
export function stackFrames(stack: string | undefined, max = 6): string[] {
  if (!stack) return [];
  const out: string[] = [];
  for (const l of stack.split("\n")) {
    const m = /([^/\\\s()]+):(\d+):\d+\)?\s*$/.exec(l);
    if (m) out.push(`${m[1]!.split("?")[0]!}:${m[2]!}`);
    if (out.length >= max) break;
  }
  return out;
}

/** The last part of a path. */
export function baseName(path: string): string {
  const parts = path.split(/[\\/]+/).filter(Boolean);
  return parts[parts.length - 1] ?? "";
}

const looksLikePath = (s: string): boolean =>
  /^[A-Za-z]:[\\/]/.test(s) ||
  s.startsWith("\\\\") ||
  /^\/(?:[^/\s]+\/)+[^/\s]*$/.test(s) ||
  /^file:\/\//i.test(s);

/** Cleans one string: a path becomes its base name, a URL loses its query and fragment, a long text is cut. */
export function cleanString(s: string): string {
  let out = s;
  if (looksLikePath(out) && !/^https?:\/\//i.test(out))
    out = fileSummary(out.replace(/^file:\/\//i, ""));
  else if (/^[a-z][a-z0-9+.-]*:\/\//i.test(out)) out = out.replace(/[?#].*$/, "");
  out = out.replace(/(?<![A-Za-z])[A-Za-z]:[\\/][^\s"'<>|]*/g, (m) => fileSummary(m));
  out = out.replace(/\bBearer\s+[A-Za-z0-9._~+/-]{8,}=*/gi, "Bearer [redacted]");
  out = out.replace(/\b(?:sk|pk|gh[pousr]|xox[a-z])[-_][A-Za-z0-9_-]{16,}/g, "[redacted]");
  if (out.length > MAX_STRING) out = `${out.slice(0, MAX_STRING)}...(${String(s.length)})`;
  return out;
}

/** Makes the data of an entry safe: secrets masked, user text reduced to its length, paths to base names. */
export function redactData(value: unknown, depth = 0, key = ""): unknown {
  if (key && SECRET_KEY.test(key)) return "[redacted]";
  if (value === null || value === undefined) return value;
  if (typeof value === "string") {
    if (key && CONTENT_KEY.test(key)) return `[text:${String(value.length)}]`;
    return cleanString(value);
  }
  if (typeof value === "number" || typeof value === "boolean") return value;
  if (typeof value === "bigint") return String(value);
  if (typeof value === "function" || typeof value === "symbol") return `[${typeof value}]`;
  if (value instanceof Error) return errorClass(value); // never its message
  if (depth >= MAX_DEPTH) return "[deep]";
  if (Array.isArray(value)) {
    const items = value.slice(0, MAX_ITEMS).map((v) => redactData(v, depth + 1, key));
    if (value.length > MAX_ITEMS) items.push(`...+${String(value.length - MAX_ITEMS)}`);
    return items;
  }
  if (typeof value === "object") {
    const out: Record<string, unknown> = {};
    let n = 0;
    for (const [k, v] of Object.entries(value as Record<string, unknown>)) {
      if (n++ >= MAX_KEYS) {
        out["..."] = "more";
        break;
      }
      out[k] = redactData(v, depth + 1, k);
    }
    return out;
  }
  return "[unknown]";
}

/** The log level shown for a stored value; anything unknown is the default. */
export const normalizeLevel = (v: unknown): Level => (isLevel(v) ? v : DEFAULT_LEVEL);

// ---------- keys ----------

export interface KeyLike {
  key: string;
  ctrlKey?: boolean;
  metaKey?: boolean;
  altKey?: boolean;
  shiftKey?: boolean;
  isComposing?: boolean;
}

/**
 * What a key press says in the log. A typed character is only "char" (never which one); a named key (Enter, Escape,
 * Backspace, arrows, F-keys) is logged as it is; a chord with Ctrl or Cmd on a letter or digit is logged in full
 * ("Ctrl+B"), since it is a command and not text. A composing key (IME) is "ime".
 */
export function keyClass(e: KeyLike): string {
  if (e.isComposing || e.key === "Process" || e.key === "Dead" || e.key === "Unidentified")
    return "ime";
  const named = Array.from(e.key).length !== 1;
  const mods = `${e.ctrlKey ? "Ctrl+" : ""}${e.metaKey ? "Meta+" : ""}${e.altKey ? "Alt+" : ""}${e.shiftKey ? "Shift+" : ""}`;
  if (named) return `${mods}${e.key === " " ? "Space" : e.key}`;
  // Ctrl+Alt is AltGr on Windows: whatever single character it types is text, not a command.
  if (e.ctrlKey && e.altKey) return "char";
  if ((e.ctrlKey || e.metaKey) && /^[A-Za-z0-9]$/.test(e.key))
    return `${mods}${e.key.toUpperCase()}`;
  // Ctrl+Alt is AltGr on Windows: the symbols it types ("[", "\\", ...) are text, not a command.
  if ((e.ctrlKey || e.metaKey) && !e.altKey && /^[-=+,./\\;'[\]`?]$/.test(e.key))
    return `${mods}${e.key}`;
  if (e.key === " ") return `${mods}Space`;
  return "char";
}

// ---------- targets ----------

/** The part of an element the descriptor reads (a DOM Element satisfies it; tests pass plain objects). */
export interface ElementLike {
  tagName: string;
  parentElement: ElementLike | null;
  getAttribute(name: string): string | null;
  closest?(selector: string): unknown;
  textContent?: string | null;
}

/** Regions whose text is the user's: no label is read from inside them. */
export const PRIVATE_SELECTOR =
  '.cm-editor, [contenteditable], textarea, input:not([type="checkbox"]):not([type="radio"]):not([type="file"]):not([type="button"]):not([type="submit"]), .editor-host, .note-list, .note-row, [data-testid="group-list"], [data-private]';
const MAX_PATH = 6;

export interface TargetInfo {
  tag: string;
  role?: string;
  testid?: string;
  label?: string;
  /** data-testid of the ancestors, nearest first. */
  path?: string[];
  /** The element sits where the user's text is: no label was read. */
  priv?: true;
}

/**
 * Describes an event target: tag, role, data-testid, and (outside the regions that show the user's text) its data-command or data-debug-label; plus the testids of its ancestors.
 */
export function describeTarget(el: ElementLike | null): TargetInfo | null {
  if (!el || typeof el.tagName !== "string") return null;
  const tag = el.tagName.toLowerCase();
  const out: TargetInfo = { tag };
  const role = el.getAttribute("role");
  if (role) out.role = role;
  const testid = el.getAttribute("data-testid");
  if (testid) out.testid = testid;
  const priv = typeof el.closest === "function" && !!el.closest(PRIVATE_SELECTOR);
  if (priv) out.priv = true;
  else {
    // Opt-in only: a fixed name the app put on the element. Never aria-label or visible text (they can be the user's).
    const label = el.getAttribute("data-command") ?? el.getAttribute("data-debug-label");
    if (label && /^[\w.:-]{1,60}$/.test(label)) out.label = label;
  }
  const path: string[] = [];
  for (let p = el.parentElement; p && path.length < MAX_PATH; p = p.parentElement) {
    const id = p.getAttribute("data-testid");
    if (id) path.push(id);
  }
  if (path.length) out.path = path;
  return out;
}

// ---------- filters, export ----------

export interface EntryFilter {
  level: Level;
  /** Categories hidden (empty = all shown). */
  hiddenCats?: ReadonlySet<string>;
  text?: string;
}

const texts = new WeakMap<LogEntry, string>();
/** The searchable text of an entry, built once per entry. */
const entryText = (e: LogEntry): string => {
  let t = texts.get(e);
  if (t === undefined) {
    t = `${e.cat} ${e.msg} ${e.data ? JSON.stringify(e.data) : ""}`.toLowerCase();
    texts.set(e, t);
  }
  return t;
};

/** Whether one entry passes the filter (`f.text` already trimmed and lower-cased by the caller via `normalizeQuery`). */
export function entryMatches(e: LogEntry, f: EntryFilter, q: string): boolean {
  return (
    levelEnabled(e.level, f.level) &&
    !f.hiddenCats?.has(e.cat) &&
    (q === "" || entryText(e).includes(q))
  );
}

export const normalizeQuery = (text: string | undefined): string =>
  (text ?? "").trim().toLowerCase();

/** Entries at `level` or more important, in shown categories, containing the search text. */
export function filterEntries(entries: readonly LogEntry[], f: EntryFilter): LogEntry[] {
  const q = normalizeQuery(f.text);
  return entries.filter((e) => entryMatches(e, f, q));
}

/** One JSON object per line (the export file). */
export function toJsonl(entries: readonly LogEntry[]): string {
  return entries.map((e) => JSON.stringify(e)).join("\n") + (entries.length ? "\n" : "");
}

const pad = (n: number, w = 2): string => String(n).padStart(w, "0");
/** HH:MM:SS.mmm in local time. */
export function formatTime(t: number): string {
  const d = new Date(t);
  return `${pad(d.getHours())}:${pad(d.getMinutes())}:${pad(d.getSeconds())}.${pad(d.getMilliseconds(), 3)}`;
}

/** One entry as a line of text (the copy button). */
export function formatEntry(e: LogEntry): string {
  const data = e.data && Object.keys(e.data).length ? ` ${JSON.stringify(e.data)}` : "";
  return `${formatTime(e.t)} ${e.level.toUpperCase().padEnd(5)} ${e.cat} ${e.msg}${data}`;
}

/** Whether a received message is a log entry of the right shape (the channel is shared with nothing else, but check). */
export function parseEntry(v: unknown): LogEntry | null {
  if (v === null || typeof v !== "object") return null;
  const e = v as Record<string, unknown>;
  if (
    typeof e.t !== "number" ||
    !isLevel(e.level) ||
    typeof e.cat !== "string" ||
    typeof e.msg !== "string"
  )
    return null;
  return {
    t: e.t,
    level: e.level,
    cat: e.cat,
    msg: e.msg,
    ...(e.data && typeof e.data === "object" ? { data: e.data as Record<string, unknown> } : {}),
    ...(typeof e.w === "string" ? { w: e.w } : {}),
  };
}
