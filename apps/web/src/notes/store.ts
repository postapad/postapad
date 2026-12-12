// App-level notes store: owns the StorageBackend, an in-memory index of every note (live and trashed),
// the selected note and the sidebar view/search state. DOM-free (the UI reads it through ./useNotes).
//
// Editor binding (for the editor task):
//   selectedId()/subscribeNotes()        which note is open and when that changes
//   openNote(id)                         select a note and return its record ({ text, rev, ... }) or null
//   getText(id)                          the exact stored text and its rev
//   saveText(id, text, expectedRev?)     write exact text; returns the new rev. expectedRev defaults to the
//                                        rev this store last saw; pass the rev from getText/saveText for
//                                        a conflict-safe editor. Rejects with StorageError (`conflict`, ...).
// The editor never parses or rewrites frontmatter itself; metadata edits go through updateMetadata.
// The index follows the backend's change events, so edits made anywhere update the list.
//
// Startup is two steps so a large vault shows its list at once: the index is built from the storage summaries
// (no note text; `ready`), then the texts are read in chunks in the background for search (`indexed`). Until
// then a search matches unindexed notes by title only and the sidebar says it is still reading notes.
import {
  DEFAULT_NOTE_COLOR,
  DEFAULT_NOTE_SHAPE,
  StorageError,
  createNoteText,
  type Ulid,
  formatDateTime,
  findLabelMatches,
  markdownBody,
  isInGroup,
  parseNote,
  renameNoteLabel,
  ulid,
  updateMetadata,
  type GroupPath,
  type GroupTrashResult,
  type MetadataPatch,
  type NoteColor,
  type NoteShape,
  type NoteRecord,
  type StorageBackend,
} from "@postapad/core";
import { getSettings, setSettings } from "../settings";
import { todayOf, type NoteSort } from "@postapad/core";
import { createBackend } from "./backend";
import { HandoverRefused, withNotesHandedOver } from "./handover";
import { dropLinks, feedLinks, resetLinks, syncEntries } from "./backlinks";
import {
  countOverdue,
  countViews,
  entryFromSummary,
  foldLabelName,
  indexText,
  selectNotes,
  type NoteEntry,
  type NoteView,
  type ViewCounts,
} from "./model";

export interface NotesState {
  /** The first full index build finished (titles, times, flags of every note). */
  ready: boolean;
  /** Every note's text is in the search index (false while the background read after a (re)load runs). */
  indexed: boolean;
  view: NoteView;
  /** Committed search text (never a half-composed IME string). */
  query: string;
  /** Show only pinned notes (not kept between sessions). */
  pinnedOnly: boolean;
  /** List only the notes in this group and below it (`null` = every note). Not kept between sessions. */
  groupFilter: string | null;
  selectedId: string | null;
  /** Bumps on every change of entries, view, query, selection or sort. */
  revision: number;
}

let backend: StorageBackend | null = null;
let unwatch: (() => void) | null = null;
let entries = new Map<string, NoteEntry>();
let state: NotesState = {
  ready: false,
  indexed: false,
  view: "notes",
  query: "",
  pinnedOnly: false,
  groupFilter: null,
  selectedId: null,
  revision: 0,
};
let cache: { key: string; list: NoteEntry[] } | null = null;
let startPromise: Promise<void> | null = null;
const listeners = new Set<() => void>();
const inflight = new Map<string, Promise<void>>();

function publish(patch: Partial<NotesState> = {}): void {
  state = { ...state, ...patch, revision: state.revision + 1 };
  cache = null;
  listeners.forEach((fn) => fn());
}

export function subscribeNotes(fn: () => void): () => void {
  listeners.add(fn);
  return () => listeners.delete(fn);
}
export const getNotesState = (): NotesState => state;
export const selectedId = (): string | null => state.selectedId;
export const getEntry = (id: string): NoteEntry | undefined => entries.get(id);
export const selectedEntry = (): NoteEntry | undefined =>
  state.selectedId === null ? undefined : entries.get(state.selectedId);
export const getBackend = (): StorageBackend => {
  if (!backend) throw new Error("notes store not started");
  return backend;
};

// ---- write access ----
// The session (session.ts) decides whether this tab may change notes (it owns the vault lock and finished the
// startup recovery). Until then, and in a read-only second tab, actions are disabled and refuse to run.
let writeCheck: () => boolean = () => true;
let beforeChange: ((id: string) => Promise<void>) | null = null;
const beforeChangeHooks = new Set<(id: string) => Promise<void>>();

export function setWriteCheck(fn: () => boolean): void {
  writeCheck = fn;
}
/** Re-render subscribers after the write access changed. */
export function refreshAccess(): void {
  publish();
}
/** The store is loaded and this tab may change notes. */
export const canWrite = (): boolean => backend !== null && state.ready && writeCheck();
/** The editor binding writes the pending text of a note before a store action changes that note. */
export function setBeforeChange(fn: ((id: string) => Promise<void>) | null): void {
  beforeChange = fn;
}
/**
 * Another place that edits note text (a sticker editor) writes what it still holds for a note before a store
 * action changes that note. Returns the function that removes it.
 */
export function addBeforeChange(fn: (id: string) => Promise<void>): () => void {
  beforeChangeHooks.add(fn);
  return () => void beforeChangeHooks.delete(fn);
}
function writableBackend(): StorageBackend {
  if (!canWrite()) throw new StorageError("unavailable", "notes cannot be changed in this tab now");
  return getBackend();
}
async function settle(id: string): Promise<void> {
  const key = id.toUpperCase();
  try {
    await Promise.all([beforeChange?.(key), ...[...beforeChangeHooks].map((fn) => fn(key))]);
  } catch {
    // A failed save stays pending (mirror); the action itself is rev-checked.
  }
}

/** Writes what the editor still holds for a note before an action reads its stored text (history snapshots). */
export const flushPending = (id: string): Promise<void> => settle(id);

/** The defined label names, folded: a `[name]` on a dated line is a label only when it is in this set. */
let labelSet: ReadonlySet<string> | undefined;
export const getSearchLabelNames = (): ReadonlySet<string> | undefined => labelSet;
/** Tells the list which names are labels (for `due:` / `start:` and the due sort); the list is rebuilt on a change. */
export function setSearchLabelNames(names: readonly string[]): void {
  const next = new Set(names.map(foldLabelName));
  const prev = labelSet;
  if (prev?.size === next.size && [...next].every((n) => prev.has(n))) return;
  labelSet = next;
  publish();
}

/** The visible list for the current view, query and (persisted) sort. Memoized per state revision. */
export function visibleNotes(): NoteEntry[] {
  const { noteSort: sort, noteSortReverse: reverse } = getSettings();
  const key = `${state.revision}|${sort}|${String(reverse)}`;
  if (cache?.key === key) return cache.list;
  const all = selectNotes(
    entries.values(),
    state.view,
    sort,
    state.query,
    state.pinnedOnly,
    labelSet,
    reverse,
  );
  const only = state.groupFilter;
  const list =
    only === null
      ? all
      : only === ""
        ? all.filter((e) => e.group === "") // "No group": only the notes that sit in no group
        : all.filter((e) => isInGroup(e.group, only));
  cache = { key, list };
  return list;
}
let paneCache: { revision: number; lists: Map<string, NoteEntry[]> } | null = null;
/**
 * A list for one pane of the wide sidebar: the current view and search, its own sort, optionally limited to a group
 * (`group`: null = every note) and to pinned notes. Memoized per state revision.
 */
export function notesFor(
  sort: NoteSort,
  reverse: boolean,
  group: string | null,
  pinnedOnly: boolean,
): NoteEntry[] {
  if (paneCache?.revision !== state.revision)
    paneCache = { revision: state.revision, lists: new Map() };
  const key = `${sort}|${String(reverse)}|${group ?? "\u0000"}|${String(pinnedOnly)}`;
  const hit = paneCache.lists.get(key);
  if (hit) return hit;
  const all = selectNotes(
    entries.values(),
    state.view,
    sort,
    state.query,
    pinnedOnly || state.pinnedOnly,
    labelSet,
    reverse,
  );
  const list =
    group === null
      ? all
      : group === ""
        ? all.filter((e) => e.group === "")
        : all.filter((e) => isInGroup(e.group, group));
  paneCache.lists.set(key, list);
  return list;
}
let overdueCache: { key: string; n: number } | null = null;
/** The number of overdue items across the notes (the badge of the Calendar and Due entries). */
export function overdueCount(): number {
  const ctx = { now: Date.now() };
  const key = `${state.revision}|${todayOf(ctx)}`;
  if (overdueCache?.key !== key)
    overdueCache = { key, n: countOverdue(entries.values(), labelSet, ctx) };
  return overdueCache.n;
}
export const viewCounts = (): ViewCounts => countViews(entries.values());
export const allEntries = (): NoteEntry[] => [...entries.values()];

export function setView(view: NoteView): void {
  if (view !== state.view) publish({ view });
}
/** Commit a search query. Callers must not pass text from an unfinished IME composition. */
export function setQuery(query: string): void {
  if (query !== state.query) publish({ query });
}
export function setPinnedOnly(pinnedOnly: boolean): void {
  if (pinnedOnly !== state.pinnedOnly) publish({ pinnedOnly });
}
/** Shows only the notes of a group (and its subgroups); `""` only the notes without a group; `null` every note. */
export function setGroupFilter(group: string | null): void {
  if (group !== state.groupFilter) publish({ groupFilter: group });
}
export function setSort(sort: NoteSort, reverse = false): void {
  setSettings({ noteSort: sort, noteSortReverse: reverse });
  publish();
}

// ---- index maintenance ----

// A burst of changes made by another program reports one event per note. Reading them all at once would exceed what
// a backend accepts in flight (the desktop sidecar answers "busy" past 256 and those notes would never show), so
// reads for the index wait for a free slot.
const MAX_INDEX_READS = 32;
let activeReads = 0;
const readWaiters: (() => void)[] = [];

async function withReadSlot<T>(fn: () => Promise<T>): Promise<T> {
  if (activeReads >= MAX_INDEX_READS)
    await new Promise<void>((resolve) => readWaiters.push(resolve));
  else activeReads++;
  try {
    return await fn();
  } finally {
    const next = readWaiters.shift();
    if (next)
      next(); // the slot passes straight on
    else activeReads--;
  }
}

/** Waits before another read of a note that failed for a reason other than "gone" (tests shorten it). */
export const indexRetry = { delays: [500, 1500, 4000] as number[] };

async function loadOne(id: string): Promise<void> {
  const b = backend;
  if (!b) return;
  for (let attempt = 0; ; attempt++) {
    try {
      const rec = await withReadSlot(() => b.read(id));
      const indexed = indexText(entryFromSummary(rec), rec.text);
      entries.set(rec.id, indexed.entry);
      feedLinks(indexed.entry, indexed.links, indexed.embeds);
      return;
    } catch (err) {
      if (err instanceof StorageError && err.code === "not-found") {
        entries.delete(id.toUpperCase());
        dropLinks(id.toUpperCase());
        return;
      }
      const delay = indexRetry.delays[attempt];
      if (delay === undefined || backend !== b) {
        console.warn("could not index note", err);
        return;
      }
      await new Promise((r) => setTimeout(r, delay));
    }
  }
}

/** Shows a note another module stored (its summary is read again). */
export const refreshNote = (id: string): Promise<void> => refreshOne(id);

/** Reads several notes again (the index may have missed their last write). */
export const refreshNotes = async (ids: readonly string[]): Promise<void> => {
  await Promise.all(ids.map((id) => refreshOne(id)));
};

function refreshOne(id: string): Promise<void> {
  // Serialize per id so a slow read never overwrites a newer one.
  const prev = inflight.get(id) ?? Promise.resolve();
  const next = prev
    .then(() => loadOne(id))
    .then(() => {
      if (inflight.get(id) === next) inflight.delete(id);
      if (state.selectedId !== null && !entries.has(state.selectedId))
        state = { ...state, selectedId: null };
      publish();
    });
  inflight.set(id, next);
  return next;
}

async function loadAll(): Promise<void> {
  const b = getBackend();
  const [live, trash] = await Promise.all([b.list(), b.list({ in: "trash" })]);
  const next = new Map<string, NoteEntry>();
  const stale = new Set<string>();
  for (const s of [...live, ...trash]) {
    const old = entries.get(s.id);
    if (old?.rev !== s.rev) stale.add(s.id);
    next.set(s.id, old?.rev === s.rev ? old : entryFromSummary(s));
  }
  entries = next;
  syncEntries(entries, stale);
  if (state.selectedId !== null && !entries.has(state.selectedId))
    state = { ...state, selectedId: null };
  const run = ++indexRun;
  publish({ ready: true, indexed: false });
  void indexTexts(b, run);
}

/** Notes read per transaction while indexing texts; between chunks the page stays responsive. */
const INDEX_CHUNK = 500;
/** Bumped by every full (re)load; an older background indexing run stops. */
let indexRun = 0;

const yieldToEventLoop = (): Promise<void> => new Promise((resolve) => setTimeout(resolve, 0));

/** Background step of a (re)load: reads the texts of every entry without a search text, in chunks. */
async function indexTexts(b: StorageBackend, run: number): Promise<void> {
  const ids = [...entries.values()].filter((e) => e.haystack === null).map((e) => e.id);
  try {
    for (let i = 0; i < ids.length; i += INDEX_CHUNK) {
      const records = await b.readMany(ids.slice(i, i + INDEX_CHUNK));
      if (run !== indexRun || backend !== b) return;
      for (const rec of records) {
        const cur = rec && entries.get(rec.id);
        // A note that changed meanwhile is (or will be) rebuilt from its change event.
        if (rec && cur?.haystack === null && cur.rev === rec.rev) {
          const indexed = indexText(cur, rec.text);
          entries.set(rec.id, indexed.entry);
          feedLinks(indexed.entry, indexed.links, indexed.embeds);
        }
      }
      if (state.query !== "") publish(); // a running search sees the notes indexed so far
      await yieldToEventLoop();
      if (run !== indexRun || backend !== b) return;
    }
  } catch (err) {
    // Search keeps matching titles of what could not be read; the next (re)load tries again.
    console.warn("could not index note texts", err);
  }
  if (run === indexRun && backend === b) publish({ indexed: true });
}

// ---- bulk changes ----
// A bulk operation (import) makes thousands of writes. Re-indexing and re-rendering after each one is quadratic
// (3,000 files took minutes), so while one runs, backend events are only counted; the index is rebuilt once at
// the end. Nothing is skipped: loadAll reads every stored note.
/** A group with more notes than this is changed under `runBulk`. */
const BULK_GROUP_NOTES = 20;
let bulkDepth = 0;
let bulkDirty = false;

/** Runs `fn` with per-event indexing paused, then indexes everything that changed. */
export async function runBulk<T>(fn: () => Promise<T>): Promise<T> {
  bulkDepth++;
  try {
    return await fn();
  } finally {
    bulkDepth--;
    if (bulkDepth === 0 && bulkDirty) {
      bulkDirty = false;
      await loadAll();
    }
  }
}

/** True once this window has started opening its vault (windows that never call `startNotes` stay false). */
export const notesStarting = (): boolean => startPromise !== null;

/** Create the backend, index its notes and follow its changes. Safe to call twice. */
export function startNotes(custom?: StorageBackend): Promise<void> {
  if (startPromise) return startPromise;
  startPromise = (async () => {
    backend = custom ?? (await createBackend());
    unwatch = backend.watch((ev) => {
      if (bulkDepth > 0 && ev.origin === "local") {
        bulkDirty = true;
        return;
      }
      if (ev.kind === "note") {
        if (ev.change === "purged") {
          entries.delete(ev.id);
          dropLinks(ev.id);
          publish();
          // A read that an earlier event started may still land after this delete and bring the note back; the
          // per-id queue runs this read after it. If the id exists again (purged then created by an editor that
          // saves via a temp file), this is also what shows it.
          void refreshOne(ev.id);
        } else void refreshOne(ev.id);
      } else if (ev.kind === "reset") {
        // A backend that was closed under us (version change) resets before it goes: the list stays as it was
        // and the session asks for a reload.
        loadAll().catch((err: unknown) => console.warn("could not reload the note list", err));
      }
    });
    await loadAll();
  })();
  return startPromise;
}

/** Test hook: close the backend and forget everything. */
export async function resetNotesForTests(): Promise<void> {
  unwatch?.();
  await backend?.close();
  backend = null;
  unwatch = null;
  entries = new Map();
  resetLinks();
  inflight.clear();
  readWaiters.length = 0;
  activeReads = 0;
  bulkDepth = 0;
  bulkDirty = false;
  startPromise = null;
  indexRun++;
  state = {
    ready: false,
    indexed: false,
    view: "notes",
    query: "",
    pinnedOnly: false,
    groupFilter: null,
    selectedId: null,
    revision: state.revision + 1,
  };
  cache = null;
  listeners.clear();
}

// ---- editor binding ----

export async function openNote(id: string): Promise<NoteRecord | null> {
  try {
    await settle(id); // a sticker editor may still hold text of this note: it is written before the note is shown
    const rec = await getBackend().read(id);
    publish({ selectedId: rec.id });
    return rec;
  } catch (err) {
    if (err instanceof StorageError && err.code === "not-found") return null;
    throw err;
  }
}
export function closeNote(): void {
  if (state.selectedId !== null) publish({ selectedId: null });
}
/** The full stored record (text, rev, trash state, read-only reason), or null when the note does not exist. */
export async function readNote(id: string): Promise<NoteRecord | null> {
  try {
    return await getBackend().read(id);
  } catch (err) {
    if (err instanceof StorageError && err.code === "not-found") return null;
    throw err;
  }
}
export async function getText(id: string): Promise<{ text: string; rev: string }> {
  const rec = await getBackend().read(id);
  return { text: rec.text, rev: rec.rev };
}
export async function saveText(id: string, text: string, expectedRev?: string): Promise<string> {
  const rev = expectedRev ?? entries.get(id.toUpperCase())?.rev;
  if (rev === undefined) throw new StorageError("not-found", "note is not in the index");
  const sum = await writableBackend().write(id, text, { expectedRev: rev });
  await refreshOne(sum.id); // the new rev is known when this resolves
  return sum.rev;
}

// ---- actions (commands and sidebar buttons) ----

/** Create a note (and show it). `body` is its text after the frontmatter (empty for a blank note). */
export async function createNote(body = "", opts: CreateNoteOptions = {}): Promise<string> {
  const now = formatDateTime();
  const id = ulid();
  const text = createNoteText(
    {
      id,
      created: now,
      updated: now,
      ...(opts.title !== undefined ? { title: opts.title } : {}),
      ...(opts.overview ? { overview: true } : {}),
      ...(opts.aiChat !== undefined ? { "ai-chat": opts.aiChat as Ulid } : {}),
      ...(opts.labels && opts.labels.length > 0 ? { labels: opts.labels } : {}),
      ...(opts.topics && opts.topics.length > 0 ? { topics: opts.topics } : {}),
    },
    body,
  );
  const sum = await writableBackend().create(text, opts.group ? { group: opts.group } : {});
  await refreshOne(sum.id);
  // A new note is shown in the main list, unless the caller keeps the current note open.
  if (opts.open !== false) publish({ selectedId: sum.id, view: "notes", query: "" });
  return sum.id;
}

export interface CreateNoteOptions {
  /** Written as the `title` key (the note's displayed title). */
  title?: string;
  /** The AI chat the note was saved from (the `ai-chat` key). */
  aiChat?: string;
  /** Note-local labels the note starts with (the `labels` key). */
  labels?: readonly string[];
  /** Topics the note starts with (the `topics` key). */
  topics?: readonly string[];
  /** The group the note starts in. */
  group?: GroupPath;
  /** Mark the note as its group's overview page (the `overview` key). */
  overview?: boolean;
  /** Show the new note (default). False keeps the current note open. */
  open?: boolean;
}

/**
 * Moves a note to the Trash. A window that edits the note is asked to hand it over first (its unsaved text is written
 * into the note, so it ends up in the trashed note and not in a copy). False when that window did not: nothing
 * changed, and a notice with Retry was shown.
 */
export async function trashNote(
  id: string,
  opts: { expectedRev?: string; abortIf?: () => boolean } = {},
): Promise<boolean> {
  writableBackend();
  let aborted = false;
  const r = await withNotesHandedOver(
    [id],
    async () => {
      await settle(id); // text typed just before is saved into the note, not left to become a copy
      if (opts.abortIf?.()) {
        aborted = true;
        return;
      } // the user came back to the note meanwhile: nothing changes
      const sum = await writableBackend().trash(
        id,
        opts.expectedRev === undefined ? {} : { expectedRev: opts.expectedRev },
      );
      await refreshOne(sum.id);
      if (state.selectedId === id.toUpperCase()) publish({ selectedId: null });
    },
    () => void trashNote(id, opts).catch((err: unknown) => console.warn("trash failed", err)),
  );
  return r.ok && !aborted;
}

/**
 * Takes back the creation of a note nobody has touched: deletes it for good (the one delete that skips the Trash,
 * allowed only because the caller verified that the stored bytes are still exactly what `createNote` wrote, so the
 * note never held anything of the user's). The note is trashed first, with `expectedRev`, and purged right after
 * with the rev of that step: a write that lands in between makes either step fail with `conflict` and the note
 * stays (in the Trash at worst). Returns false when another window kept the note or the rev no longer matched.
 */
export async function discardNewNote(
  id: string,
  expectedRev: string,
  abortIf: () => boolean = () => false,
): Promise<boolean> {
  const b = writableBackend();
  let done = false;
  const r = await withNotesHandedOver(
    [id],
    async () => {
      await settle(id);
      if (abortIf()) return; // the user came back to the note meanwhile: it stays
      const trashed = await b.trash(id, { expectedRev });
      await refreshOne(trashed.id);
      if (abortIf()) {
        // Came back during the step: put it back as it was; it is never purged.
        await refreshOne((await b.restore(trashed.id)).id);
        return;
      }
      await b.purge(trashed.id, { expectedRev: trashed.rev });
      entries.delete(trashed.id);
      dropLinks(trashed.id);
      done = true;
      publish();
    },
    () => undefined,
  );
  return r.ok && done;
}
export async function restoreNote(id: string): Promise<void> {
  const sum = await writableBackend().restore(id);
  await refreshOne(sum.id);
}

/** The ids of the notes in the Trash right now. */
export function trashedIds(): string[] {
  const out: string[] = [];
  for (const e of entries.values()) if (e.trashedAt !== null) out.push(e.id);
  return out;
}

/** Deleting trashed notes stopped on an error; the `deleted` notes before it are gone for good. */
export class PurgeStopped extends Error {
  constructor(
    readonly deleted: number,
    cause: unknown,
  ) {
    super("deleting the trashed notes stopped", { cause });
  }
}

/**
 * Deletes trashed notes for good (with their attachments). Only called from an explicit, confirmed user action.
 * Ids that are no longer in the Trash (also when restored elsewhere meanwhile) are skipped. Returns how many notes
 * were deleted; on another error rejects with `PurgeStopped` saying how many were deleted before it.
 */
export async function purgeTrashedNotes(ids: readonly string[]): Promise<number> {
  const b = writableBackend();
  let n = 0;
  const run = async (): Promise<void> => {
    for (const id of ids) {
      const e = entries.get(id.toUpperCase());
      if (e?.trashedAt == null) continue;
      try {
        await b.purge(e.id);
      } catch (err) {
        if (!(err instanceof StorageError && err.code === "not-trashed")) throw err;
        await refreshOne(e.id); // restored elsewhere: it stays, and the list shows it where it is now
        continue;
      }
      entries.delete(e.id);
      dropLinks(e.id);
      n++;
    }
  };
  try {
    if (ids.length > BULK_GROUP_NOTES) await runBulk(run);
    else await run();
  } catch (err) {
    throw new PurgeStopped(n, err);
  } finally {
    publish(); // the notes deleted so far leave the list also when a later one failed
  }
  return n;
}

/**
 * Deletes a group with everything in it the safe way: every note goes to the trash (one shared
 * `trashedAt`), then the folders go. Text typed into an open or pending note of the group is saved
 * first, so it ends up in the trashed note and not in a copy. All or nothing in the backend.
 */
export async function trashGroup(path: GroupPath): Promise<GroupTrashResult> {
  const members = (await writableBackend().list()).filter((sum) => isInGroup(sum.group, path));
  const r = await withNotesHandedOver(
    members.map((m) => m.id),
    () => trashGroupNow(path, members),
    () => void trashGroup(path).catch((err: unknown) => console.warn("group trash failed", err)),
  );
  if (!r.ok) throw new HandoverRefused();
  return r.value;
}

async function trashGroupNow(
  path: GroupPath,
  members: readonly { id: string }[],
): Promise<GroupTrashResult> {
  for (const sum of members) await settle(sum.id);
  // A large group changes many notes: the list is rebuilt once at the end instead of once per note.
  const run = <T>(fn: () => Promise<T>): Promise<T> =>
    members.length > BULK_GROUP_NOTES ? runBulk(fn) : fn();
  // Write access is checked again after the awaits, as trashNote does.
  const result = await run(() => writableBackend().trashGroup(path));
  if (members.length <= BULK_GROUP_NOTES) for (const sum of result.notes) await refreshOne(sum.id);
  if (state.selectedId !== null && result.notes.some((n) => n.id === state.selectedId)) {
    publish({ selectedId: null });
  }
  return result;
}

export interface LabelRewritePlan {
  /** Notes (outside the trash) that hold the label. */
  notes: number;
  /** Labels `[name]` and `~~[name]~~` in them. */
  occurrences: number;
}

export interface LabelRewriteResult {
  notes: number;
  occurrences: number;
  /** Notes that changed while the rewrite ran (or could not be written); left as they were. */
  skipped: string[];
  /**
   * Notes that use the old name as a label but were left with `[old]` because the rename refuses them (the new
   * name clashes with a link reference definition, contains `~~`, or the note is read-only or from a newer
   * version). Their ids, in vault order.
   */
  refused: string[];
}

/** True when `text` uses `from` as a label (which a rename that changed nothing therefore refused). */
function usesLabel(text: string, from: string): boolean {
  try {
    return findLabelMatches(markdownBody(parseNote(text)), [from]).length > 0;
  } catch {
    return false;
  }
}

const REWRITE_CHUNK = 200;

/** Counts, without writing, what `renameLabelInNotes` would rewrite. Read-only notes and the trash are left out. */
export async function planLabelRewrite(from: string, to: string): Promise<LabelRewritePlan> {
  const b = getBackend();
  const ids = (await b.list()).map((x) => x.id);
  const plan: LabelRewritePlan = { notes: 0, occurrences: 0 };
  for (let i = 0; i < ids.length; i += REWRITE_CHUNK) {
    for (const rec of await b.readMany(ids.slice(i, i + REWRITE_CHUNK))) {
      if (!rec) continue;
      const n = countRewrite(rec.text, from, to);
      if (n > 0) {
        plan.notes++;
        plan.occurrences += n;
      }
    }
    await yieldToEventLoop();
  }
  return plan;
}

function countRewrite(text: string, from: string, to: string): number {
  try {
    return renameNoteLabel(text, from, to).count;
  } catch {
    return 0; // a read-only note is never rewritten
  }
}

/**
 * Rewrites `[from]` and `~~[from]~~` to `[to]` in every note outside the trash, as one bulk operation. Only the
 * label names change (and `updated`, as for any saved change); open and pending notes are saved first, each
 * note is written against the rev it was read at, and a note that changed meanwhile is skipped and reported,
 * and so is a note the rename refuses (it keeps `[from]`). Nothing is deleted.
 */
export async function renameLabelInNotes(
  from: string,
  to: string,
  now: () => Date = () => new Date(),
  offsetMinutes?: number,
): Promise<LabelRewriteResult> {
  const b = writableBackend();
  const result: LabelRewriteResult = { notes: 0, occurrences: 0, skipped: [], refused: [] };
  const ids = (await b.list()).map((x) => x.id);
  for (const id of ids) await settle(id);
  await runBulk(async () => {
    for (let i = 0; i < ids.length; i += REWRITE_CHUNK) {
      for (const rec of await b.readMany(ids.slice(i, i + REWRITE_CHUNK))) {
        if (!rec) continue;
        let next: string;
        let count: number;
        try {
          ({ text: next, count } = renameNoteLabel(rec.text, from, to));
          if (count === 0) {
            if (usesLabel(rec.text, from)) result.refused.push(rec.id);
            continue;
          }
          try {
            next = updateMetadata(next, { updated: formatDateTime(now(), offsetMinutes) });
          } catch {
            // The block cannot be rewritten (invalid frontmatter): the label rename alone is saved.
          }
        } catch {
          if (usesLabel(rec.text, from)) result.refused.push(rec.id); // read-only note
          continue;
        }
        try {
          await writableBackend().write(rec.id, next, { expectedRev: rec.rev });
          result.notes++;
          result.occurrences += count;
        } catch (err) {
          console.warn("label rewrite: a note was not written", err);
          result.skipped.push(rec.id);
        }
      }
      await yieldToEventLoop();
    }
  });
  return result;
}

/** Moves one note into a group (`""` = no group). Text typed just before is saved first. */
export async function moveNote(id: string, group: GroupPath): Promise<void> {
  writableBackend();
  await settle(id);
  const sum = await writableBackend().move(id, group);
  await refreshOne(sum.id);
}

/** Creates a group (and any missing parent). A group that already exists is left as it is. */
export async function createGroup(path: GroupPath): Promise<void> {
  await writableBackend().createGroup(path);
}

/**
 * Renames or moves a group with its subgroups and notes (`renameGroup`). Pending text of the notes inside is
 * saved first; a large group is re-indexed once at the end.
 */
export async function renameGroup(from: GroupPath, to: GroupPath): Promise<void> {
  const members = (await writableBackend().list()).filter((sum) => isInGroup(sum.group, from));
  for (const sum of members) await settle(sum.id);
  const big = members.length > BULK_GROUP_NOTES;
  await (big ? runBulk : <T>(fn: () => Promise<T>) => fn())(() =>
    writableBackend().renameGroup(from, to),
  );
  if (!big) for (const sum of members) await refreshOne(sum.id);
}

/**
 * Brings a deleted group back: every note in the trash that is in `path` (or below it) and was trashed at
 * `trashedAt` is restored into its own folder, which is re-created. Returns how many notes came back.
 */
export async function restoreGroup(path: GroupPath, trashedAt: number): Promise<number> {
  const trash = await writableBackend().list({ in: "trash" });
  const members = trash.filter((sum) => sum.trashedAt === trashedAt && isInGroup(sum.group, path));
  const restoreAll = async (): Promise<void> => {
    for (const sum of members) await writableBackend().restore(sum.id);
  };
  if (members.length > BULK_GROUP_NOTES) await runBulk(restoreAll);
  else {
    await restoreAll();
    for (const sum of members) await refreshOne(sum.id);
  }
  return members.length;
}

/**
 * Frontmatter edit without regenerating the block (updateMetadata keeps every other byte). A change
 * also sets `updated` (FORMAT.md §3.3); a patch that changes nothing writes nothing. A function patch is computed
 * from the note's text after pending edits are saved (so it builds on them); returning null writes nothing.
 */
export async function patchMetadata(
  id: string,
  patchOrMake: MetadataPatch | ((text: string) => MetadataPatch | null),
  now: () => Date = () => new Date(),
  offsetMinutes?: number,
): Promise<void> {
  writableBackend();
  await settle(id);
  const rec = await writableBackend().read(id);
  const patch = typeof patchOrMake === "function" ? patchOrMake(rec.text) : patchOrMake;
  if (patch === null || updateMetadata(rec.text, patch) === rec.text) return;
  const next = updateMetadata(rec.text, {
    updated: formatDateTime(now(), offsetMinutes),
    ...patch,
  });
  if (next !== rec.text) await saveText(rec.id, next, rec.rev);
}
export const archiveNote = (id: string) => patchMetadata(id, { archived: true });
export const unarchiveNote = (id: string) => patchMetadata(id, { archived: null });
/** Marks the note as its group's overview page, or removes the mark (only the `overview` line changes). */
export const setOverview = (id: string, on: boolean) =>
  patchMetadata(id, { overview: on ? true : null });
export const setPinned = (id: string, pinned: boolean) =>
  patchMetadata(id, { pinned: pinned ? true : null });
/** Colour and/or shape in one write; the default value removes its key (FORMAT.md section 3.3). */
export const setNoteStyle = (id: string, style: { color?: NoteColor; shape?: NoteShape }) =>
  patchMetadata(id, {
    ...(style.color !== undefined && {
      color: style.color === DEFAULT_NOTE_COLOR ? null : style.color,
    }),
    ...(style.shape !== undefined && {
      shape: style.shape === DEFAULT_NOTE_SHAPE ? null : style.shape,
    }),
  });
