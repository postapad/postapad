// Preload: exposes the narrow, frozen `window.postapadDesktop`. No ipcRenderer, Node module or Electron
// object reaches the page; each member calls one fixed channel and copies its arguments into fresh plain values.
import { contextBridge, ipcRenderer, type IpcRendererEvent } from "electron";
import {
  CHANNELS,
  DESKTOP_GLOBAL,
  type BackendRequest,
  type DesktopBoot,
  type DesktopDialogs,
  type DesktopWebLayer,
  type OpenedFile,
  type PostapadDesktop,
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
  webLayer,
  dialogs,
};

// Freezing the objects here freezes the copies; contextBridge hands the page a frozen proxy.
for (const o of [
  api.vault,
  api.window,
  api.backend,
  api.files,
  api.update,
  webLayer,
  dialogs,
  api,
]) {
  Object.freeze(o);
}
contextBridge.exposeInMainWorld(DESKTOP_GLOBAL, api);
