// Preload: exposes the narrow, frozen `window.postapadDesktop`. No ipcRenderer, Node module or Electron
// object reaches the page; each member calls one fixed channel and copies its arguments into fresh plain values.
import { contextBridge, ipcRenderer, type IpcRendererEvent } from "electron";
import {
  CHANNELS,
  DESKTOP_GLOBAL,
  type AgyEvent,
  type AiProxyEvent,
  type AiProxyRequest,
  type BackendRequest,
  type DesktopGitConnectRequest,
  type DesktopBoot,
  type DesktopDialogs,
  type DesktopPlugins,
  type DesktopRemoteAccess,
  type DesktopWebLayer,
  type OpenedFile,
  type PostapadDesktop,
  type RemoteAccessState,
  type SaveFileRequest,
  type SaveKind,
  type ShellQuestion,
  type Unsubscribe,
} from "@postapad/core";

const boot = ipcRenderer.sendSync(CHANNELS.boot) as DesktopBoot | null;

/** One internal listener per channel, fanned out to page callbacks that receive only the payload. */
function listener<T>(channel: string): (cb: (payload: T) => void) => Unsubscribe {
  const callbacks = new Set<(payload: T) => void>();
  let attached = false;
  const onEvent = (_e: IpcRendererEvent, payload: T): void => {
    for (const cb of [...callbacks]) cb(payload);
  };
  return (cb) => {
    if (typeof cb !== "function") throw new TypeError("callback required");
    callbacks.add(cb);
    if (!attached) {
      ipcRenderer.on(channel, onEvent);
      attached = true;
    }
    return () => {
      callbacks.delete(cb);
    };
  };
}

const onAiEvent = listener<AiProxyEvent>(CHANNELS.aiEvent);
const onAgyEvent = listener<AgyEvent>(CHANNELS.aiAgyEvent);
const onFilesOpen = listener<OpenedFile[]>(CHANNELS.filesOpen);

// Main's notices: listened for from the start, and kept until the page subscribes, so one that arrives
// between a reload and the page's `onAsk` (or while no callback is registered) is not lost.
const askCallbacks = new Set<(q: ShellQuestion) => void>();
const heldQuestions: ShellQuestion[] = [];
ipcRenderer.on(CHANNELS.dialogAsk, (_e: IpcRendererEvent, q: ShellQuestion) => {
  if (askCallbacks.size === 0) heldQuestions.push(q);
  else for (const cb of [...askCallbacks]) cb(q);
});

/** A layer id as main expects it: a string, or `null` for the embedded layer. */
const layerId = (id: string | null): string | null => (id === null ? null : String(id));

const invoke = <T>(channel: string, ...args: unknown[]): Promise<T> =>
  ipcRenderer.invoke(channel, ...args) as Promise<T>;

const webLayer: DesktopWebLayer = {
  state: () => invoke(CHANNELS.webState),
  download: () => invoke(CHANNELS.webDownload),
  cancel: () => invoke(CHANNELS.webCancel),
  apply: () => invoke(CHANNELS.webApply),
  applyAnyway: () => invoke(CHANNELS.webApplyAnyway),
  prepared: (token) => {
    ipcRenderer.send(CHANNELS.webPrepared, String(token));
  },
  booted: (id) => {
    ipcRenderer.send(CHANNELS.webBooted, layerId(id));
  },
  bootFailed: (id) => {
    ipcRenderer.send(CHANNELS.webBootFailed, layerId(id));
  },
  onState: listener(CHANNELS.webChanged),
  onPrepare: listener(CHANNELS.webPrepare),
};

const dialogs: DesktopDialogs = {
  onAsk: (cb) => {
    if (typeof cb !== "function") throw new TypeError("callback required");
    askCallbacks.add(cb);
    for (const q of heldQuestions.splice(0)) cb(q);
    ipcRenderer.send(CHANNELS.dialogReady);
    return () => {
      askCallbacks.delete(cb);
    };
  },
  answer: (id, index) => {
    ipcRenderer.send(CHANNELS.dialogAnswer, Number(id), Number(index));
  },
};

// Plugins: a fresh array of strings and a string are all that cross into main; the reply is plain data.
const plugins: DesktopPlugins = {
  declareNet: (origins) => invoke(CHANNELS.pluginsDeclareNet, Array.from(origins, String)),
  requestNet: (req) =>
    invoke(CHANNELS.pluginsRequestNet, {
      origin: String(req.origin),
      plugin: String(req.plugin),
      label: String(req.label),
      replaces: req.replaces === null ? null : String(req.replaces),
      kind: String(req.kind),
    }),
  narrowNet: (origins) => invoke(CHANNELS.pluginsNarrowNet, Array.from(origins, String)),
  downloadFromUrl: (url) => invoke(CHANNELS.pluginsDownload, String(url)),
};

// Remote access: a bind name and a port go to main, never an address; admin params are copied as plain JSON.
const remoteAccess: DesktopRemoteAccess = {
  state: () => invoke(CHANNELS.remoteState),
  start: (config) =>
    invoke(CHANNELS.remoteStart, { bind: String(config.bind), port: Number(config.port) }),
  stop: () => invoke(CHANNELS.remoteStop),
  admin: (method, params) =>
    invoke(CHANNELS.remoteAdmin, {
      method: String(method),
      params: JSON.parse(JSON.stringify(params ?? {})) as unknown,
    }),
  // A relayed device's session messages: plain JSON copies, checked again in main.
  peer: (call) => invoke(CHANNELS.remotePeer, JSON.parse(JSON.stringify(call)) as unknown),
  onState: listener<RemoteAccessState>(CHANNELS.remoteChanged),
};

const api: PostapadDesktop = {
  shellApi: boot?.shellApi ?? 0,
  os: boot?.os ?? "linux",
  info: () => invoke(CHANNELS.info),
  vault: {
    current: () => invoke(CHANNELS.vaultCurrent),
    recent: () => invoke(CHANNELS.vaultRecent),
    choose: () => invoke(CHANNELS.vaultChoose),
    openDefault: () => invoke(CHANNELS.vaultDefault),
    open: (id) => invoke(CHANNELS.vaultOpen, String(id)),
    forget: (id) => invoke(CHANNELS.vaultForget, String(id)),
    reveal: (noteId) =>
      noteId === undefined
        ? invoke(CHANNELS.vaultReveal)
        : invoke(CHANNELS.vaultReveal, String(noteId)),
    onChanged: listener(CHANNELS.vaultChanged),
    onOpening: listener(CHANNELS.vaultOpening),
  },
  backend: {
    open: () => invoke(CHANNELS.scOpen),
    request: (req: BackendRequest) => {
      ipcRenderer.send(CHANNELS.scReq, {
        id: Number(req.id),
        method: String(req.method),
        params: req.params,
      });
    },
    cancel: (id: number) => {
      ipcRenderer.send(CHANNELS.scCancel, Number(id));
    },
    onFrame: listener(CHANNELS.scFrame),
    close: () => invoke(CHANNELS.scClose),
  },
  window: {
    setAlwaysOnTop: (on) => invoke(CHANNELS.windowAlwaysOnTop, on === true),
    isAlwaysOnTop: () => invoke(CHANNELS.windowIsAlwaysOnTop),
    focus: () => invoke(CHANNELS.windowFocus),
    setTitleBarColor: (color) => invoke(CHANNELS.windowTitleBar, String(color)),
  },
  ai: {
    keys: {
      has: (id) => invoke(CHANNELS.aiKeysHas, String(id)),
      set: (id, key) => invoke(CHANNELS.aiKeysSet, String(id), String(key)),
      remove: (id) => invoke(CHANNELS.aiKeysRemove, String(id)),
    },
    // A fresh array of strings: nothing of the page's objects crosses into main.
    declare: (origins) => invoke(CHANNELS.aiDeclare, Array.from(origins, String)),
    configure: (id, baseUrl) => invoke(CHANNELS.aiConfigure, String(id), String(baseUrl)),
    request: (req: AiProxyRequest) => {
      // Fresh plain values only: nothing of the page's objects (getters, proxies) crosses into main.
      const headers: Record<string, string> = {};
      for (const [k, v] of Object.entries(req.headers)) headers[String(k)] = String(v);
      ipcRenderer.send(CHANNELS.aiRequest, {
        id: Number(req.id),
        providerId: String(req.providerId),
        method: String(req.method),
        url: String(req.url),
        headers,
        body: req.body === null ? null : String(req.body),
      });
    },
    abort: (id: number) => {
      ipcRenderer.send(CHANNELS.aiAbort, Number(id));
    },
    onEvent: onAiEvent,
    agy: {
      status: () => invoke(CHANNELS.aiAgyStatus),
      choose: () => invoke(CHANNELS.aiAgyChoose),
      check: () => invoke(CHANNELS.aiAgyCheck),
      confirm: () => invoke(CHANNELS.aiAgyConfirm),
      // Only an id and the prompt text cross into main; the executable and its arguments are main's.
      run: (req) => {
        ipcRenderer.send(CHANNELS.aiAgyRun, { id: Number(req.id), prompt: String(req.prompt) });
      },
      abort: (id: number) => {
        ipcRenderer.send(CHANNELS.aiAgyAbort, Number(id));
      },
      onEvent: onAgyEvent,
    },
  },
  openExternal: (url) => invoke(CHANNELS.openExternal, String(url)),
  saveFile: (opts) => {
    const copy: SaveFileRequest = {
      suggestedName: String(opts.suggestedName),
      bytes: opts.bytes,
      kind: String(opts.kind) as SaveKind,
    };
    return invoke(CHANNELS.saveFile, copy);
  },
  files: {
    onOpen: (cb) => {
      const off = onFilesOpen(cb);
      ipcRenderer.send(CHANNELS.filesReady);
      return off;
    },
  },
  update: {
    check: () => invoke(CHANNELS.updateCheck),
    download: () => invoke(CHANNELS.updateDownload),
    install: () => invoke(CHANNELS.updateInstall),
    onState: listener(CHANNELS.updateState),
  },
  // The token goes to main once, inside `connect`; no member ever returns it.
  github: {
    status: () => invoke(CHANNELS.githubStatus),
    connect: (req) => {
      const copy: DesktopGitConnectRequest = {
        owner: String(req.owner),
        name: String(req.name),
        branch: req.branch === null ? null : String(req.branch),
        token: String(req.token),
        remember: req.remember === true,
      };
      return invoke(CHANNELS.githubConnect, copy);
    },
    disconnect: () => invoke(CHANNELS.githubDisconnect),
    request: (op, args) =>
      invoke(CHANNELS.githubRequest, { op: String(op), args: Array.from(args) }),
    syncState: (op, arg) => invoke(CHANNELS.githubSyncState, { op: String(op), arg }),
  },
  webLayer,
  dialogs,
  plugins,
  remoteAccess,
};

// Freezing the objects here freezes the copies; contextBridge hands the page a frozen proxy.
for (const o of [
  api.vault,
  api.window,
  api.backend,
  api.files,
  api.update,
  api.github,
  webLayer,
  dialogs,
  plugins,
  remoteAccess,
  api.ai?.keys,
  api.ai?.agy,
  api.ai,
  api,
]) {
  Object.freeze(o);
}
contextBridge.exposeInMainWorld(DESKTOP_GLOBAL, api);
