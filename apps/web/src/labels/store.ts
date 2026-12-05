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
import { canWrite, getBackend, getNotesState, subscribeNotes } from "../notes/store";
import { getSettings, setSettings, subscribeSettings } from "../settings";
import {
  DEFAULT_LABELS,
  LABEL_COLORS,
  SETTINGS_KEY,
  normalizeLabels,
  parseRaw,
  type LabelColor,
  type LabelDef,
} from "../settings/schema";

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

/** Serializes loads and writes so each starts from the last stored rev. */
function enqueue<T>(job: () => Promise<T>): Promise<T> {
  const run = queue.then(job, job);
  queue = run.catch(() => undefined);
  return run;
}

/** User-defined labels saved in the device settings, or null when the user never saved any. */
function legacyLabels(): LabelDef[] | null {
  let text: string | null = null;
  try {
    text = globalThis.localStorage?.getItem(SETTINGS_KEY) ?? null;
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
  const b = backend;
  // Shown at once; written in order. Every item gets a key so later edits find its entry.
  const items = withSlots(
    (next as readonly Item[]).map((d) => (d.key === undefined ? withKey(d) : d)),
  );
  publish({ defs: items });
  const gen = generation;
  return enqueue(() => writeVault(b, items, gen)).catch((err: unknown) => {
    console.warn("could not save the label definitions", err);
    void enqueue(() => loadVault(b));
    return false;
  });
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
  const vault = b.capabilities.vaultFiles && (b.capabilities.persistent || !!options.allowVolatile);
  if (!vault) {
    useSettings();
    return Promise.resolve();
  }
  backend = b;
  publish({ source: "vault" });
  stops.push(
    b.watch((ev) => {
      // Own writes are already applied; another tab's (or app's) change is read again.
      const theirs =
        ev.origin === "external" && ev.kind === "vault-file" && ev.name === LABELS_FILE_NAME;
      if (theirs || ev.kind === "reset") void enqueue(() => loadVault(b));
    }),
  );
  return enqueue(() => loadVault(b));
}

/** Follows the notes store: once it has opened its backend, labels come from that vault. */
export function startLabels(): void {
  if (stops.length || backend) return;
  useSettings();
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
        if (now && !could && backend && file.text === null && legacyLabels() !== null) {
          const b = backend;
          void enqueue(() => loadVault(b));
        }
        could = now;
      }),
    );
  };
  const unsub = subscribeNotes(tryStart);
  tryStart();
}

function stopLabels(): void {
  stops.forEach((s) => s());
  stops = [];
  backend = null;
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
  };
  listeners.clear();
}
