// The label definitions the app uses (editor chips, hotkeys, views, dialog), from one source:
// - the vault file `.postapad/labels.json` (docs/FORMAT.md 5.4) when the storage keeps vault files across
//   reloads; the first time, definitions saved in the device settings (`labels`) are copied into it. The
//   settings value is left as it is (never delete user data).
// - otherwise (session-only storage) the settings field `labels`, as before.
// A file that is invalid or from a newer version is never rewritten: the app shows a warning and uses the
// default set (invalid) or the file's labels (newer) read-only.
import {
  LABELS_FILE_NAME,
  LABEL_SLOT_COUNT,
  StorageError,
  createLabelsFile,
  parseLabelsFile,
  resolveLabels,
  writeLabelsFile,
  type LabelsFileEntry,
  type LabelsFileLabel,
  type StorageBackend,
  type VaultFileRecord,
} from "@postapad/core";
import { canWrite, getBackend, getNotesState, refreshNote, subscribeNotes } from "../notes/store";
import { optionalGlobal } from "../optional-env";
import { names } from "../profiles/active";
import { createCopy } from "../notes/recovery";
import { getSettings, setSettings, subscribeSettings } from "../settings";
import {
  DEFAULT_LABELS,
  LABEL_COLORS,
  normalizeLabels,
  parseRaw,
  type LabelColor,
  type LabelDef,
} from "@postapad/core";
import { copyLabels, parseUnmergedList, previewMerge, type UnmergedCopy } from "./unmerged";
import { scopedKey } from "../storage/mirror-scope";
import {
  claimGoneWriter,
  whenWriterGone,
  WRITER_ID,
  WRITER_ID_PATTERN,
} from "../storage/writer-liveness";

/** A label definition as the app shows it. `slot` is the resolved hotkey slot (1..9) or null. */
export interface LabelView extends LabelDef {
  readonly slot: number | null;
}

/** Entries carry a session-unique key (kept through the spreads in defs.ts) that ties them to the file. */
type Item = LabelView & { readonly key?: number };

export type LabelsSource = "settings" | "vault";
/** Why the definitions cannot be changed right now. */
export type LabelsProblem = "invalid-file" | "newer-file" | "unavailable" | null;

export interface LabelsState {
  readonly defs: readonly LabelView[];
  readonly source: LabelsSource;
  /** The vault file was read (or found missing); false while loading or in settings mode. */
  readonly loaded: boolean;
  readonly problem: LabelsProblem;
  /** Copies that could not be written in place, oldest first (see `UNMERGED_LABELS_KEY`). */
  readonly unmerged: readonly UnmergedCopy[];
  /** This tab may act on the copies (it is the writing tab); a read-only tab only shows them. */
  readonly writer: boolean;
}

const isLabelColor = (c: string | null): c is LabelColor =>
  c !== null && (LABEL_COLORS as readonly string[]).includes(c);
/** Colors the app has no swatch for (and unknown names) are shown gray; the file keeps its value. */
const displayColor = (c: string | null): LabelColor => (isLabelColor(c) ? c : "gray");

let nextKey = 1;
const withKey = <T extends LabelDef>(d: T): T & { key: number } => ({ ...d, key: nextKey++ });

/** Hotkey slots for a list: explicit `fixed` slots first, then free slots in order (as in core). */
function assignSlots(fixed: readonly (number | null)[]): (number | null)[] {
  const taken = new Set<number>();
  const out = fixed.map((s) => (s !== null && !taken.has(s) ? (taken.add(s), s) : null));
  let next = 1;
  for (let i = 0; i < out.length; i++) {
    if (out[i] !== null) continue;
    while (next <= LABEL_SLOT_COUNT && taken.has(next)) next++;
    if (next > LABEL_SLOT_COUNT) break;
    out[i] = next;
    taken.add(next);
  }
  return out;
}

const fromSettings = (defs: readonly LabelDef[]): Item[] => {
  const slots = assignSlots(defs.map(() => null));
  return defs.map((d, i) => withKey({ name: d.name, color: d.color, slot: slots[i]! }));
};

// ---- state

let state: LabelsState = {
  defs: fromSettings(getSettings().labels),
  source: "settings",
  loaded: false,
  problem: null,
  unmerged: [],
  writer: false,
};
const listeners = new Set<() => void>();

function publish(patch: Partial<LabelsState>): void {
  state = { ...state, ...patch };
  listeners.forEach((fn) => fn());
}

export const getLabelsState = (): LabelsState => state;
export const getLabelDefs = (): readonly LabelView[] => state.defs;
export function subscribeLabels(fn: () => void): () => void {
  listeners.add(fn);
  return () => listeners.delete(fn);
}

// ---- vault file

interface FileState {
  /** Exact text of the file, or null when there is none. */
  text: string | null;
  rev: string | null;
  /** Parsed entries of `text` (empty when none or invalid). */
  entries: readonly LabelsFileEntry[];
  /** Key of each entry of `text`, in file order. */
  keys: number[];
}

let backend: StorageBackend | null = null;
let file: FileState = { text: null, rev: null, entries: [], keys: [] };
let queue: Promise<unknown> = Promise.resolve();
/** Bumps whenever the definitions are re-read from the file; edits made before that are dropped. */
let generation = 0;
let stops: (() => void)[] = [];
/** This tab may write the vault (it owns it and finished recovery); a read-only second tab never writes. */
let mayWrite: () => boolean = () => true;
/**
 * The newest edit that is not stored yet (its text is also in the synchronous pending copy), and the generation it
 * was made on.
 */
let pending: { readonly items: readonly Item[]; readonly gen: number } | null = null;

/** Serializes loads and writes so each starts from the last stored rev. */
function enqueue<T>(job: () => Promise<T>): Promise<T> {
  const run = queue.then(job, job);
  queue = run.catch(() => undefined);
  return run;
}

// ---- pending copy (the same safety net as notes: recovery is based on the stored rev)

/** Device-local copy of the newest label edit, written in the same synchronous step as the edit. */
/** Unscoped key (the browser); the desktop app adds the vault id, see `pendingLabelsKey()`. */
export const PENDING_LABELS_KEY = names().pendingLabels;
export const pendingLabelsKey = (): string => scopedKey(PENDING_LABELS_KEY);
/** The copy of page `writer` (every page has its own, so two windows editing labels never touch each other's). */
const writerLabelsKey = (writer: string): string => scopedKey(`${PENDING_LABELS_KEY}:w-${writer}`);
/** This page's own copy. */
export const ownPendingLabelsKey = (): string => writerLabelsKey(WRITER_ID);

/** Every copy of the current vault: the key of a page (with its writer id) or a key without one. */
function labelMirrorKeys(): { key: string; writer?: string }[] {
  const out: { key: string; writer?: string }[] = [];
  try {
    const ls = optionalGlobal.localStorage;
    if (!ls) return out;
    const head = `${PENDING_LABELS_KEY}:w-`;
    for (let i = 0; i < ls.length; i++) {
      const key = ls.key(i);
      if (key === null) continue;
      if (key === pendingLabelsKey()) out.push({ key });
      else if (key.startsWith(head)) {
        const writer = key.slice(head.length).split(":")[0] ?? "";
        if (WRITER_ID_PATTERN.test(writer) && writerLabelsKey(writer) === key)
          out.push({ key, writer });
      }
    }
  } catch {
    // Blocked storage: nothing to recover.
  }
  return out;
}
/**
 * Copies that could not be written in place (the stored file changed since), as a JSON list, oldest first. Kept,
 * never dropped: a later one is added, never written over an earlier one.
 */
export const UNMERGED_LABELS_KEY = names().pendingLabelsUnmerged;
export const unmergedLabelsKey = (): string => scopedKey(UNMERGED_LABELS_KEY);

interface PendingLabels {
  /** The exact text for `labels.json`. */
  text: string;
  /** The stored rev the text is based on (null: there was no file). */
  base: string | null;
  at: number;
}

function lsGet(key: string): string | null {
  try {
    return optionalGlobal.localStorage?.getItem(key) ?? null;
  } catch {
    return null;
  }
}
/** False when the value could not be stored (full or blocked). */
function lsSet(key: string, value: string): boolean {
  try {
    const ls = optionalGlobal.localStorage;
    if (!ls) return false;
    ls.setItem(key, value);
    return true;
  } catch {
    return false; // full or blocked: the write itself still runs
  }
}
function lsRemove(key: string): void {
  try {
    optionalGlobal.localStorage?.removeItem(key);
  } catch {
    // Nothing to do.
  }
}

/** Mirrors `items` as the text that would be written now, based on the rev stored now. */
function mirror(items: readonly Item[]): void {
  const text = writeLabelsFile(file.text, fileLabels(items).labels);
  const value: PendingLabels = { text, base: file.rev, at: Date.now() };
  lsSet(ownPendingLabelsKey(), JSON.stringify(value));
}

function asPending(v: unknown): PendingLabels | null {
  if (typeof v !== "object" || v === null) return null;
  const o = v as Partial<PendingLabels>;
  if (typeof o.text !== "string" || (o.base !== null && typeof o.base !== "string")) return null;
  return { text: o.text, base: o.base, at: typeof o.at === "number" ? o.at : 0 };
}

function readMirror(key = ownPendingLabelsKey()): PendingLabels | null {
  const raw = lsGet(key);
  if (raw === null) return null;
  try {
    return asPending(JSON.parse(raw));
  } catch {
    return null;
  }
}

/**
 * Adds `m` to the unmerged list (unless the same text is there). False when that failed or the stored list cannot
 * be read: then nothing may be removed, since the list must never be written over.
 */
function keepUnmerged(m: PendingLabels): boolean {
  const raw = lsGet(unmergedLabelsKey());
  let list: PendingLabels[] = [];
  if (raw !== null) {
    try {
      const v: unknown = JSON.parse(raw);
      const items = Array.isArray(v) ? v : [v];
      const parsed = items.map(asPending);
      if (parsed.some((x) => x === null)) return false;
      list = parsed as PendingLabels[];
    } catch {
      return false;
    }
  }
  if (list.some((x) => x.text === m.text)) return true;
  const ok = lsSet(unmergedLabelsKey(), JSON.stringify([...list, m]));
  if (ok) refreshUnmerged();
  return ok;
}

function readUnmerged(): UnmergedCopy[] {
  return (parseUnmergedList(lsGet(unmergedLabelsKey())) ?? []).map((x) => ({
    text: x.text,
    at: x.at,
    labels: copyLabels(x.text),
  }));
}

/** Test hook (browser tests): adds a copy to the list the way a lost write race does. */
export function addUnmergedForTests(text: string): void {
  keepUnmerged({ text, base: "stale", at: Date.now() });
}

/** Shows the stored list (and whether this tab may act on it). */
export function refreshUnmerged(): void {
  publish({ unmerged: readUnmerged(), writer: mayWrite() });
}

/**
 * Removes the copy with `text` from the list. Only called once that content is stored elsewhere. An unreadable list
 * is never rewritten.
 */
function dropUnmerged(text: string): boolean {
  const list = parseUnmergedList(lsGet(unmergedLabelsKey()));
  if (list === null) return false;
  const rest = list.filter((x) => x.text !== text);
  if (rest.length === list.length) return true;
  if (rest.length === 0) lsRemove(unmergedLabelsKey());
  else if (!lsSet(unmergedLabelsKey(), JSON.stringify(rest))) return false;
  refreshUnmerged();
  return true;
}

/**
 * Merges a copy into the definitions (union: the copy's names are added; a name already defined keeps its colour) and removes the copy once
 * the merged list is stored. False when nothing was merged (not the writing tab, locked, or not stored): the copy
 * stays.
 */
export async function mergeUnmerged(text: string): Promise<boolean> {
  const copy = state.unmerged.find((c) => c.text === text);
  if (!copy?.labels || !mayWrite() || state.source !== "vault") return false;
  const { merged } = previewMerge(state.defs, copy.labels);
  if (!(await setLabelDefs(merged))) return false;
  return dropUnmerged(text); // setLabelDefs resolves true only once the merged list is stored
}

/** Saves a copy as a new note holding its text, then removes the copy. False when the note was not stored. */
export async function saveUnmergedAsNote(text: string): Promise<boolean> {
  if (!mayWrite() || !canWrite() || !state.unmerged.some((c) => c.text === text)) return false;
  try {
    const id = await createCopy(
      getBackend(),
      "~~~json\n" + text.replace(/\r?\n$/, "") + "\n~~~\n",
      "Unmerged labels",
    );
    await refreshNote(id);
  } catch (err) {
    console.warn("could not save the unmerged label definitions as a note", err);
    return false;
  }
  return dropUnmerged(text);
}

/** Moves the pending copy into the unmerged list (it stays where it is if that fails). */
function moveMirrorToUnmerged(): void {
  const m = readMirror();
  if (m !== null && keepUnmerged(m)) lsRemove(ownPendingLabelsKey());
}

/**
 * Writes the copy left by a session that did not finish saving. Only the tab that may write calls this.
 * Same stored rev as the copy's base: written in place. Same text already stored: only the copy is removed.
 * Anything else (the file changed since): the copy moves to `postapad:pending-labels-unmerged` and the stored
 * file wins, so neither version is deleted. An unreadable copy is left as it is.
 */
async function recoverPendingLabels(b: StorageBackend): Promise<void> {
  if (pending !== null || !mayWrite()) return; // this session's own edit is on its way / not the writer
  for (const { key, writer } of labelMirrorKeys()) {
    if (writer === WRITER_ID) continue; // this page's own copy: its own write settles it
    // Only the copy of a page that is gone, while holding its lock (no other tab restores the same copy).
    if (writer === undefined) await restoreMirror(b, key);
    else if (!(await claimGoneWriter(writer, () => restoreMirror(b, key))))
      watchLabelsWriter(b, writer);
  }
}

/** Pages whose end this tab waits for, to restore their label copy then. */
const watchedWriters = new Set<string>();
let watchStop: AbortController | null = null;

/**
 * Waits in the background until page `writer` is gone, then restores its label copy while holding that page's lock
 * (so no other tab restores the same copy; a tab that gets the lock later finds the copy removed). A page that closes
 * with unsaved label edits is therefore recovered when it closes, not only at the next start.
 */
function watchLabelsWriter(b: StorageBackend, writer: string): void {
  if (watchedWriters.has(writer) || writer === WRITER_ID) return;
  watchedWriters.add(writer);
  watchStop ??= new AbortController();
  void whenWriterGone(
    writer,
    async () => {
      const key = labelMirrorKeys().find((k) => k.writer === writer)?.key;
      if (key === undefined || backend !== b || !mayWrite()) return;
      await enqueue(async () => {
        if (pending === null && backend === b) await restoreMirror(b, key);
      });
      refreshUnmerged();
    },
    watchStop.signal,
  ).finally(() => watchedWriters.delete(writer));
}

/** A page that starts to keep a label copy while this tab lives is followed too. */
function bindMirrorEvents(b: StorageBackend): () => void {
  if (typeof window === "undefined") return () => undefined;
  const onStorage = (e: StorageEvent) => {
    if (e.key === null || e.newValue === null) return;
    const k = labelMirrorKeys().find((m) => m.key === e.key);
    if (k?.writer !== undefined) watchLabelsWriter(b, k.writer);
  };
  window.addEventListener("storage", onStorage);
  return () => window.removeEventListener("storage", onStorage);
}

/** Shows `rec` (the stored file, null: none) unless it is what this tab already has. */
function showStored(rec: VaultFileRecord | null): void {
  if ((rec?.rev ?? null) === file.rev && (rec?.text ?? null) === file.text) return;
  generation++;
  applyFile(rec?.text ?? null, rec?.rev ?? null);
}

async function restoreMirror(b: StorageBackend, key = ownPendingLabelsKey()): Promise<void> {
  const m = readMirror(key);
  if (m === null) return;
  try {
    let rec = await readFile(b);
    if (rec?.text !== m.text && (rec?.rev ?? null) === m.base) {
      try {
        const w = await b.writeVaultFile(LABELS_FILE_NAME, m.text, { expectedRev: m.base });
        lsRemove(key);
        showStored(w);
        return;
      } catch (err) {
        if (!(err instanceof StorageError && err.code === "conflict")) throw err;
        rec = await readFile(b); // written meanwhile (for example the closing page's own write landing late)
      }
    }
    // What this tab shows may be older than the file: the page that left the copy can finish its write after
    // this tab loaded, and no change event reaches this tab for it.
    showStored(rec);
    if (rec?.text === m.text) {
      lsRemove(key);
      return;
    }
    if (keepUnmerged(m)) lsRemove(key);
    console.warn(
      "label definitions saved before the page closed were not restored: the file changed",
    );
  } catch (err) {
    console.warn("could not restore the pending label definitions", err); // stays for the next start
  }
}

/** User-defined labels saved in the device settings, or null when the user never saved any. */
function legacyLabels(): LabelDef[] | null {
  let text: string | null = null;
  try {
    text = optionalGlobal.localStorage?.getItem(names().settings) ?? null;
  } catch {
    return null;
  }
  const raw = parseRaw(text).raw;
  return Object.hasOwn(raw, "labels") ? normalizeLabels(raw.labels) : null;
}

function applyFile(text: string | null, rev: string | null): void {
  if (text === null) {
    file = { text: null, rev: null, entries: [], keys: [] };
    publish({ defs: fromSettings(DEFAULT_LABELS), loaded: true, problem: null });
    return;
  }
  const parsed = parseLabelsFile(text);
  if (parsed.status === "invalid") {
    file = { text, rev, entries: [], keys: [] };
    console.warn(
      `.postapad/${LABELS_FILE_NAME} is not valid (${parsed.error}); using the default labels`,
    );
    publish({ defs: fromSettings(DEFAULT_LABELS), loaded: true, problem: "invalid-file" });
    return;
  }
  const keys = parsed.entries.map(() => nextKey++);
  file = { text, rev, entries: parsed.entries, keys };
  const defs: Item[] = resolveLabels(parsed.entries).map((l) => ({
    name: l.name,
    color: displayColor(parsed.entries[l.index]!.color),
    slot: l.slot,
    key: keys[l.index]!,
  }));
  publish({
    defs,
    loaded: true,
    problem: parsed.status === "unsupported-version" ? "newer-file" : null,
  });
}

async function readFile(b: StorageBackend): Promise<VaultFileRecord | null> {
  try {
    return await b.readVaultFile(LABELS_FILE_NAME);
  } catch (err) {
    if (err instanceof StorageError && err.code === "not-found") return null;
    throw err;
  }
}

async function loadVault(b: StorageBackend): Promise<void> {
  generation++;
  try {
    const rec = await readFile(b);
    if (rec) {
      applyFile(rec.text, rec.rev);
      return;
    }
    const legacy = legacyLabels();
    if (legacy === null) {
      applyFile(null, null);
      return;
    }
    if (!mayWrite()) {
      // Read-only tab (or still starting): show them; the tab that may write copies them (loaded again then).
      file = { text: null, rev: null, entries: [], keys: [] };
      publish({ defs: fromSettings(legacy), loaded: true, problem: null });
      return;
    }
    // One-time copy of device-local definitions into the vault. The settings value stays.
    const text = createLabelsFile(
      legacy.map((d) => ({ name: d.name, color: d.color, slot: null })),
    );
    try {
      const w = await b.writeVaultFile(LABELS_FILE_NAME, text, { expectedRev: null });
      applyFile(w.text, w.rev);
    } catch (err) {
      if (!(err instanceof StorageError && err.code === "conflict")) throw err;
      const again = await readFile(b); // another tab created it first
      applyFile(again?.text ?? null, again?.rev ?? null);
    }
  } catch (err) {
    console.warn("could not read the label definitions", err);
    publish({ loaded: true, problem: "unavailable" });
  }
}

/**
 * File labels for the list `items` (what the user sees, every item keyed) plus the entries the app does not
 * show (unusable names, duplicates), which stay next to the entry that preceded them in the file.
 */
function fileLabels(items: readonly Item[]): { labels: LabelsFileLabel[]; keys: number[] } {
  const index = new Map(file.keys.map((k, i) => [k, i]));
  const kept = new Set(items.map((d) => d.key));
  const after = new Map<number | null, number[]>();
  let anchor: number | null = null;
  file.keys.forEach((k, i) => {
    if (kept.has(k)) anchor = k;
    else if (!file.entries[i]!.usable) after.set(anchor, [...(after.get(anchor) ?? []), i]);
  });
  const labels: LabelsFileLabel[] = [];
  const keys: number[] = [];
  const pushHidden = (k: number | null) => {
    for (const i of after.get(k) ?? []) {
      const e = file.entries[i]!;
      labels.push({ name: e.name, color: e.color, slot: e.slot, from: i });
      keys.push(file.keys[i]!);
    }
    after.delete(k);
  };
  pushHidden(null);
  for (const d of items) {
    const i = index.get(d.key!);
    const e = i === undefined ? undefined : file.entries[i];
    if (i !== undefined && e) {
      // Unchanged values are passed as written (NFD name, a color the app has no swatch for).
      labels.push({
        name: e.name.normalize("NFC") === d.name ? e.name : d.name,
        color: displayColor(e.color) === d.color ? e.color : d.color,
        slot: e.slot,
        from: i,
      });
    } else {
      labels.push({ name: d.name, color: d.color, slot: null });
    }
    keys.push(d.key!);
    pushHidden(d.key!);
  }
  for (const k of [...after.keys()]) pushHidden(k);
  return { labels, keys };
}

/** Display slots of `items`: explicit file slots first, then the free ones in order. */
function withSlots(items: readonly Item[]): Item[] {
  const index = new Map(file.keys.map((k, i) => [k, i]));
  const fixed = items.map((d) => {
    const i = d.key === undefined ? undefined : index.get(d.key);
    return i === undefined ? null : (file.entries[i]?.slot ?? null);
  });
  const slots = assignSlots(fixed);
  return items.map((d, i) => ({ ...d, slot: slots[i]! }));
}

async function writeVault(
  b: StorageBackend,
  items: readonly Item[],
  gen: number,
): Promise<boolean> {
  if (gen !== generation) return false; // made on a version that was replaced meanwhile
  const { labels, keys } = fileLabels(items);
  const text = writeLabelsFile(file.text, labels);
  try {
    const w = await b.writeVaultFile(LABELS_FILE_NAME, text, { expectedRev: file.rev });
    const parsed = parseLabelsFile(w.text);
    // Entry i of the new file is labels[i]: keys stay valid, so later edits still map to their entries.
    file = {
      text: w.text,
      rev: w.rev,
      entries: parsed.status === "invalid" ? [] : parsed.entries,
      keys,
    };
    return true;
  } catch (err) {
    if (err instanceof StorageError && err.code === "conflict") {
      await loadVault(b); // changed elsewhere (another tab): show that version
      return false;
    }
    throw err;
  }
}

// ---- public API

/**
 * Replaces the definitions (the dialog's add / rename / recolor / move / remove). Resolves to false when
 * nothing was saved (read-only file, or a newer version from another tab was loaded instead).
 */
export function setLabelDefs(next: readonly LabelDef[]): Promise<boolean> {
  if (state.source === "settings") {
    setSettings({ labels: next.map(({ name, color }) => ({ name, color })) });
    return Promise.resolve(true);
  }
  if (!state.loaded || state.problem || !backend || !mayWrite()) return Promise.resolve(false);
  // An edit made on a list that was replaced meanwhile (the file was read again) would drop the entries it does
  // not know: refuse it and show the current list instead.
  const current = new Set(state.defs.map((d) => (d as Item).key));
  if ((next as readonly Item[]).some((d) => d.key !== undefined && !current.has(d.key))) {
    publish({});
    return Promise.resolve(false);
  }
  const b = backend;
  // Shown at once; written in order. Every item gets a key so later edits find its entry.
  const items = withSlots(
    (next as readonly Item[]).map((d) => (d.key === undefined ? withKey(d) : d)),
  );
  publish({ defs: items });
  const gen = generation;
  // Synchronous pending copy first: it exists before the page could be gone.
  pending = { items, gen };
  mirror(items);
  return enqueue(() => commit(b, items, gen)).catch((err: unknown) => {
    console.warn("could not save the label definitions", err);
    void enqueue(() => loadVault(b)); // the copy stays pending for a flush or the next start
    return false;
  });
}

/**
 * Writes `items` and settles the pending copy: gone once stored, refreshed when a newer edit waits. When a version
 * from elsewhere was loaded instead (conflict), the copy moves to the unmerged list: the edit is not deleted.
 */
async function commit(b: StorageBackend, items: readonly Item[], gen: number): Promise<boolean> {
  const ok = await writeVault(b, items, gen);
  if (pending?.items === items) {
    pending = null;
    if (ok) lsRemove(ownPendingLabelsKey());
    else moveMirrorToUnmerged();
  } else if (ok && pending) {
    mirror(pending.items); // newer text waits: based on the rev just written
  }
  return ok;
}

/**
 * Writes the newest edit that is not stored yet (a failed write, or one still queued behind others). Called
 * when the page is hidden or going away, and by tests. Nothing to do when everything is stored.
 */
export function flushLabels(): Promise<void> {
  const b = backend;
  if (!b || pending === null || !mayWrite()) return Promise.resolve();
  return enqueue(async () => {
    const p = pending;
    if (p === null || backend !== b || !mayWrite()) return;
    if (p.gen === generation) {
      await commit(b, p.items, p.gen);
      return;
    }
    // The definitions were read again after the write failed, so `p.items` no longer maps onto the loaded file.
    // Write the copy only onto the version it was based on, as the next start would.
    pending = null;
    await restoreMirror(b);
  }).then(
    () => undefined,
    () => undefined,
  );
}

/**
 * Another tab changed the unmerged list (it lives in localStorage, `postapad:*`): show it. The `storage` event
 * fires only in the other tabs, so this never echoes an own write.
 */
function bindUnmergedEvents(): () => void {
  if (typeof window === "undefined") return () => undefined;
  const onStorage = (e: StorageEvent) => {
    if (e.key === null || e.key === unmergedLabelsKey()) refreshUnmerged();
  };
  window.addEventListener("storage", onStorage);
  return () => window.removeEventListener("storage", onStorage);
}

function bindPageEvents(): () => void {
  if (typeof document === "undefined" || typeof window === "undefined") return () => undefined;
  const onHide = () => void flushLabels();
  const onVisibility = () => {
    if (document.visibilityState === "hidden") onHide();
  };
  document.addEventListener("visibilitychange", onVisibility);
  window.addEventListener("pagehide", onHide);
  return () => {
    document.removeEventListener("visibilitychange", onVisibility);
    window.removeEventListener("pagehide", onHide);
  };
}

/** The exact text for `.postapad/labels.json` in an export: the stored file, else the current definitions. */
export async function labelsFileForExport(): Promise<string> {
  if (state.source === "vault") {
    await queue;
    if (file.text !== null) return file.text;
  }
  return createLabelsFile(state.defs.map((d) => ({ name: d.name, color: d.color, slot: null })));
}

function useSettings(): void {
  publish({
    defs: fromSettings(getSettings().labels),
    source: "settings",
    loaded: false,
    problem: null,
  });
  let last = JSON.stringify(getSettings().labels);
  stops.push(
    subscribeSettings((s) => {
      if (state.source !== "settings") return;
      const now = JSON.stringify(s.labels);
      if (now === last) return;
      last = now;
      publish({ defs: fromSettings(s.labels) });
    }),
  );
}

/**
 * Starts following a backend. Vault files are used when the backend keeps them across reloads
 * (`allowVolatile` lets tests use a memory backend).
 */
export function startLabelsWith(
  b: StorageBackend,
  options: { allowVolatile?: boolean; canWrite?: () => boolean } = {},
): Promise<void> {
  stopLabels();
  mayWrite = options.canWrite ?? (() => true);
  stops.push(bindUnmergedEvents());
  refreshUnmerged();
  const vault = b.capabilities.vaultFiles && (b.capabilities.persistent || !!options.allowVolatile);
  if (!vault) {
    useSettings();
    return Promise.resolve();
  }
  backend = b;
  publish({ source: "vault" });
  stops.push(bindPageEvents());
  stops.push(bindMirrorEvents(b));
  stops.push(
    b.watch((ev) => {
      // Own writes are already applied; another tab's (or app's) change is read again.
      const theirs =
        ev.origin === "external" &&
        ev.kind === "vault-file" &&
        (ev.name as string) === LABELS_FILE_NAME;
      if (theirs || ev.kind === "reset") void enqueue(() => loadVault(b));
    }),
  );
  return enqueue(async () => {
    await loadVault(b);
    await recoverPendingLabels(b); // writing tab only (mayWrite); a read-only tab leaves the copy alone
    refreshUnmerged();
  });
}

/** Follows the notes store: once it has opened its backend, labels come from that vault. */
export function startLabels(): void {
  if (stops.length || backend) return;
  useSettings();
  refreshUnmerged();
  const tryStart = () => {
    if (!getNotesState().ready || backend) return;
    unsub();
    void startLabelsWith(getBackend(), { canWrite });
    // When this tab becomes writable (startup recovery done, or the other tab closed) and the one-time copy
    // was skipped because it could not write, load again to do it. (Only then: a reload drops edits queued
    // before it.) Changes the other tab made arrive as external events anyway.
    let could = canWrite();
    stops.push(
      subscribeNotes(() => {
        const now = canWrite();
        if (now && !could && backend) {
          const b = backend;
          if (file.text === null && legacyLabels() !== null) void enqueue(() => loadVault(b));
          void enqueue(() => recoverPendingLabels(b)).then(refreshUnmerged);
        }
        could = now;
      }),
    );
  };
  const unsub = subscribeNotes(tryStart);
  tryStart();
}

function stopLabels(): void {
  watchStop?.abort();
  watchStop = null;
  watchedWriters.clear();
  stops.forEach((s) => s());
  stops = [];
  backend = null;
  pending = null;
  file = { text: null, rev: null, entries: [], keys: [] };
}

/** Test hook: forget everything and go back to the settings source. */
export async function resetLabelsForTests(): Promise<void> {
  await queue;
  stopLabels();
  state = {
    defs: fromSettings(getSettings().labels),
    source: "settings",
    loaded: false,
    problem: null,
    unmerged: [],
    writer: false,
  };
  listeners.clear();
}
