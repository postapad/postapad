// Debounced note saving with a synchronous safety net.
//
// `schedule(id, text)` remembers the latest text, mirrors it into localStorage
// (`postapad:pending:<id>`) in the same synchronous step, and writes it to storage
// 500 ms after the last change. A flush (visibility hidden, pagehide, or called by the
// app) writes immediately. The mirror is removed only after the write succeeded, so a
// tab that dies between keystroke and write leaves the text behind; `recoverPending`
// writes it on the next start. Pending text is never silently dropped.
//
// Pure of DOM types: storage, timers and page events are injected (and default to the
// browser globals).

import { optionalGlobal } from "../optional-env";
import { names } from "../profiles/active";
import { scopedPrefix } from "./mirror-scope";

/** The unscoped prefix (the browser); the desktop app adds the vault id, see `pendingPrefix()`. */
export const PENDING_PREFIX = names().pendingPrefix;
/** The prefix of the current vault's pending entries. Entries of other vaults do not start with it. */
export const pendingPrefix = (): string => scopedPrefix(PENDING_PREFIX);
export const DEFAULT_DELAY_MS = 500;

/** The part of `localStorage` used here. */
export interface PendingStorage {
  getItem(key: string): string | null;
  setItem(key: string, value: string): void;
  removeItem(key: string): void;
  key(index: number): string | null;
  readonly length: number;
}

export interface PendingEntry {
  readonly id: string;
  readonly text: string;
  /** When the text was last scheduled (ms since the epoch). */
  readonly at: number;
  /**
   * The storage rev the text is based on (see `SaveSchedulerOptions.baseOf`). Recovery may write the text in
   * place only while the stored note still has this rev. Absent in entries written without `baseOf`.
   */
  readonly base?: string;
  /**
   * The text this tab was writing when `text` was recorded (absent when no write was running, or when it wrote
   * `text` itself). Such a write can still land after the tab is gone, and then the stored rev is no longer
   * `base`. If the stored text equals this one, the stored note is this tab's own write, and recovery may still
   * write `text` over it in place (revs are opaque, so the rev that write produces cannot be recorded ahead).
   */
  readonly writing?: string;
}

export interface SaveSchedulerOptions {
  /** Persists `text` for note `id`; rejects on failure. */
  write(id: string, text: string): Promise<void>;
  /** Called when a write failed; the text stays pending and is retried on the next flush. */
  onError?(id: string, error: unknown): void;
  /**
   * The rev the text of `id` is based on, recorded next to it in the mirror (refreshed after every successful
   * write while newer text waits). Lets recovery tell "stored note unchanged since" from "changed meanwhile"
   * without comparing clocks.
   */
  baseOf?(id: string): string | null | undefined;
  delayMs?: number;
  /** Default: `globalThis.localStorage` when usable, else no mirror. */
  storage?: PendingStorage | null;
  now?: () => number;
}

function defaultStorage(): PendingStorage | null {
  try {
    return optionalGlobal.localStorage ?? null;
  } catch {
    return null; // access denied (privacy mode, sandboxed frame)
  }
}

function encode(
  text: string,
  at: number,
  base: string | null | undefined,
  writing: string | null = null,
): string {
  const entry: { text: string; at: number; base?: string; writing?: string } = { text, at };
  if (typeof base === "string") entry.base = base;
  if (writing !== null && writing !== text) entry.writing = writing;
  return JSON.stringify(entry);
}

function decode(id: string, raw: string | null): PendingEntry | null {
  if (raw === null) return null;
  try {
    const value = JSON.parse(raw) as {
      text?: unknown;
      at?: unknown;
      base?: unknown;
      writing?: unknown;
    };
    if (typeof value.text !== "string") return null;
    const at = typeof value.at === "number" ? value.at : 0;
    return {
      id,
      text: value.text,
      at,
      ...(typeof value.base === "string" ? { base: value.base } : {}),
      ...(typeof value.writing === "string" ? { writing: value.writing } : {}),
    };
  } catch {
    return null;
  }
}

/** Pending entries left in `storage` (by a tab that did not finish saving). */
export function readPending(storage: PendingStorage | null = defaultStorage()): PendingEntry[] {
  if (!storage) return [];
  const out: PendingEntry[] = [];
  for (let i = 0; i < storage.length; i++) {
    const key = storage.key(i);
    if (!key?.startsWith(pendingPrefix())) continue;
    const id = key.slice(pendingPrefix().length);
    const entry = decode(id, storage.getItem(key));
    if (entry) out.push(entry);
  }
  return out;
}

export interface RecoverResult {
  /** Ids whose pending text was written and cleared. */
  readonly recovered: string[];
  /** Ids whose write failed; their text stays in the mirror for the next start. */
  readonly failed: { id: string; error: unknown }[];
}

/**
 * Writes every leftover pending text with `write` and clears each mirror on success.
 * `write` decides what a recovery means for the note (for example comparing with the
 * stored text, or saving a copy on conflict). A failing entry is kept, never dropped.
 */
export async function recoverPending(
  write: (entry: PendingEntry) => Promise<void>,
  storage: PendingStorage | null = defaultStorage(),
): Promise<RecoverResult> {
  const recovered: string[] = [];
  const failed: { id: string; error: unknown }[] = [];
  for (const entry of readPending(storage)) {
    try {
      await write(entry);
      // Keep it if the app scheduled newer text for this note meanwhile.
      const current = decode(entry.id, storage?.getItem(pendingPrefix() + entry.id) ?? null);
      if (current?.at === entry.at && current.text === entry.text) {
        storage?.removeItem(pendingPrefix() + entry.id);
      }
      recovered.push(entry.id);
    } catch (error) {
      failed.push({ id: entry.id, error });
    }
  }
  return { recovered, failed };
}

interface Slot {
  text: string;
  at: number;
  timer: ReturnType<typeof setTimeout> | null;
  /** Tail of the write chain of this note (writes of one note never overlap). */
  chain: Promise<void>;
  /** The text of the write that is running now (recorded in the mirror next to newer text). */
  writing: string | null;
}

/** Minimal event sources so tests can pass fakes. */
export interface PageEvents {
  document: {
    visibilityState: string;
    addEventListener(type: "visibilitychange", fn: () => void): void;
    removeEventListener(type: "visibilitychange", fn: () => void): void;
  };
  window: {
    addEventListener(type: "pagehide", fn: () => void): void;
    removeEventListener(type: "pagehide", fn: () => void): void;
  };
}

export class SaveScheduler {
  private readonly slots = new Map<string, Slot>();
  private readonly delay: number;
  private readonly storage: PendingStorage | null;
  private readonly now: () => number;
  private unbind: (() => void) | null = null;

  constructor(private readonly options: SaveSchedulerOptions) {
    this.delay = options.delayMs ?? DEFAULT_DELAY_MS;
    this.storage = options.storage === undefined ? defaultStorage() : options.storage;
    this.now = options.now ?? Date.now;
  }

  /** Remembers `text` for `id` and saves it after the debounce delay. */
  schedule(id: string, text: string): void {
    const at = this.now();
    let slot = this.slots.get(id);
    if (!slot) {
      slot = { text, at, timer: null, chain: Promise.resolve(), writing: null };
      this.slots.set(id, slot);
    }
    slot.text = text;
    slot.at = at;
    // Synchronous safety net first: this runs before the page could be gone.
    const base = this.options.baseOf?.(id);
    try {
      this.storage?.setItem(pendingPrefix() + id, encode(text, at, base, slot.writing));
    } catch {
      // Full or blocked. The newest text matters more than the in-flight one (recovery then saves a copy at
      // worst); the debounced write below still runs.
      try {
        if (slot.writing !== null)
          this.storage?.setItem(pendingPrefix() + id, encode(text, at, base));
      } catch {
        // The mirror is only a safety net.
      }
    }
    if (slot.timer !== null) clearTimeout(slot.timer);
    slot.timer = setTimeout(() => {
      slot.timer = null;
      void this.flushOne(id);
    }, this.delay);
  }

  /** True while `id` (or any note) has text that is not stored yet. */
  hasPending(id?: string): boolean {
    return id === undefined ? this.slots.size > 0 : this.slots.has(id);
  }

  /** Writes `id` (or every pending note) now. Failures stay pending and are reported via `onError`. */
  async flush(id?: string): Promise<void> {
    const ids = id === undefined ? [...this.slots.keys()] : this.slots.has(id) ? [id] : [];
    await Promise.all(ids.map((i) => this.flushOne(i)));
  }

  /** Starts flushing when the page is hidden or going away. Returns the unbind function. */
  bindPageEvents(events: PageEvents = browserEvents()): () => void {
    this.unbind?.();
    const onHide = () => {
      void this.flush();
    };
    const onVisibility = () => {
      if (events.document.visibilityState === "hidden") onHide();
    };
    events.document.addEventListener("visibilitychange", onVisibility);
    events.window.addEventListener("pagehide", onHide);
    this.unbind = () => {
      events.document.removeEventListener("visibilitychange", onVisibility);
      events.window.removeEventListener("pagehide", onHide);
      this.unbind = null;
    };
    return this.unbind;
  }

  /**
   * Forgets the pending text of `id` and removes its mirror. Only for text that is stored elsewhere (for example
   * saved as a new note): the text is gone from this scheduler after this.
   */
  discard(id: string): void {
    const slot = this.slots.get(id);
    if (slot?.timer != null) clearTimeout(slot.timer);
    this.slots.delete(id);
    try {
      this.storage?.removeItem(pendingPrefix() + id);
    } catch {
      // The mirror is only a safety net.
    }
  }

  /** Stops timers and page listeners. Pending text stays in the mirror for the next start. */
  dispose(): void {
    this.unbind?.();
    for (const slot of this.slots.values()) {
      if (slot.timer !== null) clearTimeout(slot.timer);
      slot.timer = null;
    }
  }

  private flushOne(id: string): Promise<void> {
    const slot = this.slots.get(id);
    if (!slot) return Promise.resolve();
    if (slot.timer !== null) {
      clearTimeout(slot.timer);
      slot.timer = null;
    }
    const run = slot.chain.then(async () => {
      if (this.slots.get(id) !== slot) return; // an earlier write of the chain stored it and dropped the slot
      const { text, at } = slot;
      slot.writing = text;
      try {
        await this.options.write(id, text);
      } catch (error) {
        this.options.onError?.(id, error);
        return; // stays pending (slot and mirror) for the next flush
      } finally {
        slot.writing = null;
      }
      if (slot.at !== at || slot.text !== text) {
        // Newer text arrived while writing: it is now based on the rev just written.
        if (this.slots.get(id) !== slot) return; // replaced meanwhile: the new slot keeps its own mirror
        try {
          this.storage?.setItem(
            pendingPrefix() + id,
            encode(slot.text, slot.at, this.options.baseOf?.(id)),
          );
        } catch {
          // The mirror is only a safety net.
        }
        return;
      }
      // The slot may have been replaced while writing (discard, then schedule): only the written one goes.
      if (this.slots.get(id) !== slot) return;
      this.slots.delete(id);
      try {
        this.storage?.removeItem(pendingPrefix() + id);
      } catch {
        // The mirror is only a safety net.
      }
    });
    slot.chain = run;
    return run;
  }
}

function browserEvents(): PageEvents {
  return { document, window };
}
