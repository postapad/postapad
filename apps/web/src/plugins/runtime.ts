// Starts the plugin runtime in the main window: the safe-mode decision, the plugin database, the broker with the app's
// services behind it, and the loader. Everything here is wiring; the rules are in the modules it connects.
import { planImport, withNewId, type ImportItem } from "../io/importPlan";
import { formatDateTime, resolveCollision, ulid, type StorageBackend } from "@postapad/core";
import type { NewNote, PluginManifest } from "@postapad/plugin-api";
import { lockPlugins, pluginsLocked } from "../embeds/frame-lock";
import { requestReveal } from "../editor/reveal";
import { t } from "../i18n";
import { getLabelDefs, subscribeLabels } from "../labels/store";
import { stampNow } from "../labels/stamp";
import { needsReloadFor } from "../net/connect-lock";
import { networkFetch } from "../net/network";
import {
  allEntries,
  getBackend,
  getNotesState,
  openNote,
  refreshNotes,
  runBulk,
  selectedId,
  subscribeNotes,
} from "../notes/store";
import { names } from "../profiles/active";
import { showToast } from "../shell/toast";
import { closeViews, isViewExpanded, noteWriteDeps } from "../views/store";
import { Broker, type BrokerDeps, type EditorActivity } from "./broker";
import { idbPluginDb, memoryPluginDb, type PluginDb } from "./idb";
import { seedFromApp } from "./bundled";
import { ledgerHeadOf } from "./ledger-head";
import { PluginLoader } from "./loader";
import { setPluginNetOrigins } from "./net-origins";
import { whenDesktopPluginNetDeclared } from "./desktop-net";
import { PluginRegistry } from "./registry";
import {
  clearBootCounter,
  countBoot,
  decideBoot,
  offerSafeMode,
  pluginsLoaded,
  readBootCounter,
  showSafeModeBanner,
} from "./safe-mode";
import { PluginStorage } from "./storage";

export interface PluginRuntime {
  registry: PluginRegistry;
  loader: PluginLoader;
  storage: PluginStorage;
}

let runtime: PluginRuntime | null = null;
/** The running runtime, or null (safe mode, a window that never runs plugins, not started yet). */
export const getPluginRuntime = (): PluginRuntime | null => runtime;

const runtimeListeners = new Set<() => void>();
/** Calls `fn` once the runtime exists (it starts after the app does). Returns an unsubscribe function. */
export function subscribePluginRuntime(fn: () => void): () => void {
  runtimeListeners.add(fn);
  return () => void runtimeListeners.delete(fn);
}

/** Waits until the notes store has listed the vault. */
function notesReady(): Promise<void> {
  if (getNotesState().ready) return Promise.resolve();
  return new Promise((resolve) => {
    const off = subscribeNotes(() => {
      if (!getNotesState().ready) return;
      off();
      resolve();
    });
  });
}

/** Typing on/off and the current note, from key presses in the editor; never the text. */
function editorActivity(): EditorActivity {
  const listeners = new Set<(s: { typing: boolean; noteId: string | null }) => void>();
  let typing = false;
  let timer: ReturnType<typeof setTimeout> | null = null;
  const state = () => ({ typing, noteId: selectedId() });
  const emit = (): void => {
    const s = state();
    listeners.forEach((fn) => fn(s));
  };
  const onKey = (e: KeyboardEvent): void => {
    if (e.ctrlKey || e.metaKey || e.altKey || e.key.length > 1) return; // typing, not shortcuts or navigation
    const el = e.target instanceof Element ? e.target : null;
    if (!el?.closest(".cm-editor, textarea, [contenteditable='true']")) return;
    if (!typing) {
      typing = true;
      emit();
    }
    if (timer) clearTimeout(timer);
    timer = setTimeout(() => {
      typing = false;
      emit();
    }, 1500);
  };
  let offNotes: (() => void) | null = null;
  return {
    state,
    subscribe: (fn) => {
      listeners.add(fn);
      if (listeners.size === 1) {
        document.addEventListener("keydown", onKey, true);
        offNotes = subscribeNotes(emit);
      }
      return () => {
        listeners.delete(fn);
        if (listeners.size === 0) {
          document.removeEventListener("keydown", onKey, true);
          offNotes?.();
          offNotes = null;
        }
      };
    },
  };
}

const safeGroupPart = (s: string): string =>
  s
    .replace(/[^\p{L}\p{N} _-]/gu, "")
    .trim()
    .slice(0, 60) || "plugin";

/** Notes from a plugin go into a new group through the import plan; the plugin never chooses existing notes. */
async function createNotesFor(
  plugin: PluginManifest,
  notes: readonly NewNote[],
): Promise<{ group: string; ids: string[] }> {
  const b: StorageBackend = getBackend();
  const existing = new Set<string>();
  for (const s of [...(await b.list()), ...(await b.list({ in: "trash" }))]) existing.add(s.id);
  const files = notes.map((n) => ({
    name: /\.(md|markdown|txt)$/i.test(n.name) ? n.name : `${n.name}.md`,
    bytes: new TextEncoder().encode(n.text),
  }));
  const items: ImportItem[] = planImport(files, existing, { now: Date.now(), newId: () => ulid() });
  // A name no group has, so that undoing one import never reaches an earlier one.
  const group = resolveCollision(
    // Vault data, so the name never depends on the UI language.
    `Imported from ${safeGroupPart(plugin.name.en)} ${formatDateTime(new Date()).slice(0, 10)}`,
    (await b.listGroups()).map((g) => g.split("/")[0]!),
  );
  const ids: string[] = [];
  await runBulk(async () => {
    const ready = items.filter(
      (i): i is ImportItem & { status: "ready" | "conflict" } => i.status !== "refused",
    );
    const results = await b.createMany(
      ready.map((i) => ({
        // An id that is taken gets a new one: a plugin can never overwrite or shadow an existing note.
        text: i.status === "conflict" ? withNewId(i.text, ulid()) : i.text,
        group,
      })),
      { chunkSize: 200 },
    );
    for (const r of results) if (r.ok) ids.push(r.note.id);
  });
  await refreshNotes(ids);
  return { group, ids };
}

function brokerDeps(storage: PluginStorage): BrokerDeps {
  return {
    vault: {
      list: () =>
        allEntries()
          .filter((e) => e.trashedAt === null)
          .map((e) => ({ id: e.id, group: e.group, rev: e.rev })),
      getText: noteWriteDeps.getText,
      labelNames: () => getLabelDefs().map((l) => l.name),
      ready: notesReady,
      subscribe: (fn) => {
        const a = subscribeNotes(fn);
        const b = subscribeLabels(fn);
        return () => {
          a();
          b();
        };
      },
    },
    write: noteWriteDeps,
    stamp: stampNow,
    storage,
    createNotes: createNotesFor,
    ledger: { head: () => ledgerHeadOf(getBackend()) },
    openNote: async (id, line) => {
      // `line` counts lines of the note body, the same way the roll-up views ask the editor to reveal one.
      if (line !== null) requestReveal({ id, line });
      await openNote(id);
      if (isViewExpanded()) closeViews();
    },
    editor: editorActivity(),
    // On the desktop a request waits until the shell has the page's declaration (main.tsx); on the web it is resolved.
    fetch: async (url, init) => {
      await whenDesktopPluginNetDeclared();
      return networkFetch(url, init);
    },
    netActive: (origin) => !needsReloadFor(origin),
  };
}

/**
 * Decides what plugins do at this start and, unless safe mode is on, starts them. Call before the shell renders (the
 * boot counter goes up here), and `markBooted` once it has. Resolves when the plugins are registered.
 */
export async function startPlugins(): Promise<PluginRuntime | null> {
  if (pluginsLocked()) {
    showSafeModeBanner();
    clearBootCounter();
    return null;
  }
  if (import.meta.env.VITE_DEMO === "1") {
    lockPlugins();
    return null;
  }
  const decision = decideBoot({ search: location.search, counter: readBootCounter() });
  if (decision === "safe") {
    lockPlugins();
    showSafeModeBanner();
    clearBootCounter();
    return null;
  }
  if (decision === "offer" && !(await offerSafeMode())) return null;
  countBoot();
  let db: PluginDb;
  try {
    db = idbPluginDb(names().pluginsDb);
  } catch {
    db = memoryPluginDb(); // no IndexedDB: plugins live for this session only
  }
  const registry = new PluginRegistry(db);
  await seedFromApp(registry, db).catch(() => undefined); // bundled first-party plugins; never blocks starting
  const storage = new PluginStorage(db.data);
  const broker = new Broker(brokerDeps(storage));
  const loader = new PluginLoader({
    registry,
    broker,
    createNotes: createNotesFor,
    notify: (message) => showToast(message),
  });
  runtime = { registry, loader, storage };
  runtimeListeners.forEach((fn) => fn());
  try {
    await loader.start();
    loader.subscribe(() => {
      setPluginNetOrigins(loader.netOrigins());
    });
    setPluginNetOrigins(loader.netOrigins());
  } catch {
    showToast(t("plugins.startFailed", "Plugins could not be started."));
  }
  pluginsLoaded();
  return runtime;
}
