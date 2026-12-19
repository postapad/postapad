// Starts the plugin runtime in the main window: the safe-mode decision, the plugin database, the broker with the app's
// services behind it, and the loader. Everything here is wiring; the rules are in the modules it connects.
import { planImport, withNewId, type ImportItem } from "../io/importPlan";
import {
  checkGroupPath,
  createNoteText,
  formatDateTime,
  noteBody,
  resolveCollision,
  storageChannelName,
  ulid,
  type StorageBackend,
  type Ulid,
} from "@postapad/core";
import {
  originOf,
  RpcFailure,
  socketOrigin,
  type NewNote,
  type PluginManifest,
} from "@postapad/plugin-api";
import { lockPlugins, pluginsLocked } from "../embeds/frame-lock";
import { NET_FRAME_FILE } from "../../csp";
import { requestReveal } from "../editor/reveal";
import { getActiveEditor } from "../editor/commands";
import { getBindingStatus } from "../editor/binding";
import { webSecretStore } from "../ai/panel/host";
import { getLang, t } from "../i18n";
import { getLabelDefs, subscribeLabels } from "../labels/store";
import { stampNow } from "../labels/stamp";
import { shrinkCeiling, startOrigins, trimCeiling, webGranted } from "./start-origins";
import { detectDesktop } from "../platform";
import { domNetFrameFactory, NetGate } from "../net/plugin-net-frame";
import {
  allEntries,
  flushPending,
  getBackend,
  getNotesState,
  getText,
  openNote,
  refreshNotes,
  runBulk,
  selectedId,
  subscribeNotes,
} from "../notes/store";
import { names } from "../profiles/active";
import { showToast } from "../shell/toast";
import { closeViews, isViewExpanded, noteWriteDeps } from "../views/store";
import { Broker, type BrokerDeps, type EditorActivity, type TargetedCreate } from "./broker";
import { idbPluginDb, memoryPluginDb, type PluginDb } from "./idb";
import { seedFromApp } from "./bundled";
import { ledgerHeadOf } from "./ledger-head";
import { localized, PluginLoader } from "./loader";
import { setPluginNetOrigins } from "./net-origins";
import { openPluginSettings } from "./settings-nav";
import {
  askDesktopNetFor,
  desktopNetLive,
  desktopNetReady,
  requestDesktopNet,
  revokeDesktopNet,
} from "./desktop-net";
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
import { askNewGroup } from "./group-confirm";
import { askOrigin } from "./origin-confirm";
import { KeyedCalls } from "./keyed";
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

/** Notes from a plugin go into a group that exists (or the vault root); a new group only after the user agrees. */
async function createNotesInFor(
  plugin: PluginManifest,
  req: TargetedCreate,
): Promise<{ group: string | null; ids: string[] }> {
  const b: StorageBackend = getBackend();
  let group: string | null = null;
  if (req.group !== null) {
    try {
      group = checkGroupPath(req.group, false);
    } catch {
      throw new RpcFailure("invalid", "group is not a valid group path");
    }
    const known = (await b.listGroups()).some((g) => g === group || g.startsWith(`${group}/`));
    if (!known) {
      if (!req.createGroup) throw new RpcFailure("not-found", "no such group");
      const ok = await askNewGroup({ plugin: plugin.name[getLang()] ?? plugin.name.en, group });
      if (!ok) throw new RpcFailure("declined", "the user declined the new group");
    }
  }
  const now = formatDateTime();
  // A repeat after a partly failed call writes only the notes whose ids are not there yet.
  const have = new Set(allEntries().map((e) => e.id));
  const todo = req.notes.map((n, i) => ({ n, id: req.ids[i]! })).filter((x) => !have.has(x.id));
  const ids: string[] = [];
  await runBulk(async () => {
    const results = await b.createMany(
      todo.map(({ n, id }) => ({
        text: createNoteText(
          {
            id: id as Ulid,
            created: now,
            updated: now,
            ...(n.title !== null ? { title: n.title } : {}),
          },
          // The body goes in as it is: it is never read as frontmatter.
          n.body,
        ),
        ...(group !== null ? { group } : {}),
      })),
      { chunkSize: 200 },
    );
    for (const r of results) if (r.ok) ids.push(r.note.id);
  });
  await refreshNotes(ids);
  // A plain Error, not an RpcFailure: the keyed call then stays pending, and the repeat writes what is still missing.
  if (ids.length !== todo.length) throw new Error("some notes were not saved");
  return { group, ids: [...req.ids] };
}

/** Appends to the note in the open editor as one undo step; null when the note is not open there. */
async function appendInEditorFor(
  noteId: string,
  add: (old: string) => string,
  beforeApply: (old: string, next: string) => Promise<void>,
): Promise<{ status: "ok" | "read-only" | "failed"; rev?: string } | null> {
  const ed = getActiveEditor();
  if (!ed || getBindingStatus().id?.toUpperCase() !== noteId) return null;
  if (ed.isReadOnly()) return { status: "read-only" };
  await ed.commitComposition();
  const old = ed.getValue();
  const next = add(old);
  await beforeApply(old, next);
  const start = old.length - noteBody(old).length;
  const edits = [
    {
      from: old.length - start,
      to: old.length - start,
      insert: next.slice(old.length),
      expected: "",
    },
  ];
  if (!ed.applyBodyEdits(start, edits, next)) return { status: "failed" };
  // The editor saves what it holds; the rev is the one of that save.
  await flushPending(noteId);
  return { status: "ok", rev: (await getText(noteId)).rev };
}

function brokerDeps(
  storage: PluginStorage,
  keyed: KeyedCalls,
  registry: PluginRegistry,
  gate: NetGate,
  /** Origins granted to running plugins now (the loader exists after the broker). */
  granted: () => readonly string[],
): BrokerDeps {
  return {
    vault: {
      list: () =>
        allEntries()
          .filter((e) => e.trashedAt === null)
          .map((e) => ({ id: e.id, group: e.group, rev: e.rev })),
      getText: noteWriteDeps.getText,
      labelNames: () => getLabelDefs().map((l) => l.name),
      groups: () => getBackend().listGroups(),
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
    createNotesIn: createNotesInFor,
    newId: () => ulid(),
    keyed,
    userOrigins: registry.userOrigins,
    originsApplyOnReload: detectDesktop(globalThis) === null,
    confirmOrigin: (r) => {
      const plugin = r.plugin.name[getLang()] ?? r.plugin.name.en;
      // A shell that takes grants while the page runs asks the user itself (one question, shown by main); the others
      // get the app's own dialog and the address works after the next start.
      if (desktopNetLive())
        return requestDesktopNet({
          origin: r.origin,
          plugin,
          label: localized(r.slot.label),
          replaces: r.replaces,
          kind: "slot",
        }).then((outcome) => {
          // No question reached the user (busy, a failed call): not a decline, so the plugin may ask again.
          if (outcome === "busy" || outcome === "error")
            throw new RpcFailure("unavailable", "the desktop shell could not ask");
          return outcome === "granted";
        });
      return askOrigin({
        plugin,
        label: localized(r.slot.label),
        origin: r.origin,
        replaces: r.replaces,
        reload: detectDesktop(globalThis) === null,
      });
    },
    appendInEditor: appendInEditorFor,
    // Like `fetch` on the desktop, a socket waits until the shell has the page's declaration of origins.
    openSocket: async (url, protocols) => {
      await desktopNetReady(socketOrigin(url) ?? url);
      return gate.openSocket(url, protocols);
    },
    ledger: { head: () => ledgerHeadOf(getBackend()) },
    openNote: async (id, line) => {
      // `line` counts lines of the note body, the same way the roll-up views ask the editor to reveal one.
      if (line !== null) requestReveal({ id, line });
      await openNote(id);
      if (isViewExpanded()) closeViews();
    },
    openSettings: (pluginId) => openPluginSettings(pluginId),
    editor: editorActivity(),
    // On the desktop a request waits until the shell has the page's declaration (main.tsx); on the web it is resolved.
    fetch: async (url, init, maxBytes) => {
      await desktopNetReady(originOf(url) ?? url);
      return gate.fetch(url, init, maxBytes);
    },
    netReady: async (origin) => {
      await desktopNetReady(origin);
      await gate.ensure(origin);
    },
    // Requests in flight to the origin end now; unless another running plugin still holds it.
    netRevoked: (origin) => {
      if (granted().includes(origin)) gate.refresh();
      else {
        gate.revoke(origin);
        revokeDesktopNet(origin);
      }
    },
  };
}

/**
 * Decides what plugins do at this start and, unless safe mode is on, starts them. Call before the shell renders (the
 * boot counter goes up here), and `markBooted` once it has. Resolves when the plugins are registered.
 */
/** Browser tab only: the origins in force when the page started (null until the plugins have started). */
let webCeiling: Set<string> | null = null;

/** True when the plugin holds an origin that only a reload brings in (browser tab; never on the desktop app). */
export function originsAwaitReload(pluginId: string): boolean {
  const ceiling = webCeiling;
  const rt = runtime;
  if (ceiling === null || rt === null) return false;
  return rt.loader.netOriginsOf(pluginId).some((o) => !ceiling.has(o));
}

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
  // Other tabs of this profile tell this one when a user origin changes, so a grant or revoke there is live here too.
  const originsChannel =
    typeof BroadcastChannel === "function"
      ? new BroadcastChannel(`${storageChannelName(names().pluginsDb)}:origins`)
      : null;
  const registry = new PluginRegistry(db, undefined, undefined, originsChannel);
  await seedFromApp(registry, db).catch(() => undefined); // bundled first-party plugins; never blocks starting
  // The device store of plugins is sealed at rest like the remembered AI keys.
  const storage = new PluginStorage(db.data, undefined, { secrets: webSecretStore() });
  // Plugin traffic goes through a locked net frame, never through the page (net/plugin-net-frame.ts). Only here, where
  // plugins may run, does the gate exist.
  let loaderRef: PluginLoader | null = null;
  // A browser tab fixes the origin list at page start: the gate and its frame may only narrow while the page runs, so
  // a plugin installed, enabled or approved later gets no new origin until a reload. The desktop app stays live.
  const live = detectDesktop(globalThis) !== null;
  const granted = (): readonly string[] => {
    const now = loaderRef?.netOrigins() ?? [];
    if (live) return now;
    return webGranted(now, webCeiling);
  };
  const gate = new NetGate({
    factory: domNetFrameFactory(
      document,
      `${location.origin}${import.meta.env.BASE_URL}${NET_FRAME_FILE}`,
    ),
    origins: granted,
    pageOrigin: location.origin,
    path: `${import.meta.env.BASE_URL}${NET_FRAME_FILE}`,
  });
  const broker = new Broker(
    brokerDeps(
      storage,
      new KeyedCalls(db.data, Date.now, names().pluginsDb),
      registry,
      gate,
      granted,
    ),
  );
  const loader = new PluginLoader({
    registry,
    broker,
    createNotes: createNotesFor,
    notify: (message) => showToast(message),
  });
  loaderRef = loader;
  runtime = { registry, loader, storage };
  runtimeListeners.forEach((fn) => fn());
  try {
    if (!live) {
      // Fixed before any plugin activates (so start order never matters) and only ever smaller afterwards: an origin a
      // plugin lost (disable, uninstall, revoke) does not come back until a reload.
      webCeiling = await startOrigins(registry);
      let held = new Set<string>();
      loader.subscribe(() => {
        const now = new Set(loader.netOrigins());
        if (webCeiling) shrinkCeiling(webCeiling, held, now);
        held = now;
      });
    }
    await loader.start();
    // Only once every sync has finished: a registry change during start-up leaves a second sync still activating.
    await loader.idle();
    if (webCeiling) trimCeiling(webCeiling, loader.netOrigins());
    let known = new Set(loader.netOrigins());
    loader.subscribe(() => {
      const now = loader.netOrigins();
      // Disable, uninstall or an origin change: main stops admitting what no plugin holds any more.
      for (const o of known) if (!now.includes(o)) revokeDesktopNet(o);
      known = new Set(now);
      setPluginNetOrigins(now);
      gate.refresh();
      // A plugin enabled or installed mid-session brings manifest origins main does not admit yet.
      askDesktopNetFor(loader.netGrants());
    });
    setPluginNetOrigins(loader.netOrigins());
  } catch {
    showToast(t("plugins.startFailed", "Plugins could not be started."));
  }
  pluginsLoaded();
  return runtime;
}
