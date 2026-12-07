// A scripted stand-in for `window.postapadDesktop`, for unit tests.
import type { HelloResult, HostFrame, SidecarFrame } from "@postapad/sidecar-client";
import {
  SHELL_API,
  type BackendRequest,
  type DesktopWebLayer,
  type ShellQuestion,
  type VaultRef,
  type WebLayerState,
} from "@postapad/core";
import type { DesktopApi } from "../platform";

type Frame = SidecarFrame | HostFrame;

export interface FakeDesktop {
  api: DesktopApi;
  requests: BackendRequest[];
  cancelled: number[];
  closed: number;
  /** Delivers a frame to the page, as the shell does. */
  push(frame: Frame): void;
  /** Answers every request with `reply(req)`, right away. */
  autoReply(reply: (req: BackendRequest) => unknown): void;
  /** What the page sent through `webLayer`, in order (e.g. `download`, `prepared:<token>`, `booted:null`). */
  webCalls: string[];
  /** Sets the web-layer state `webLayer.state()` returns and pushes it to `webLayer.onState` listeners. */
  setWebState(state: WebLayerState): void;
  /** Main asks the page to flush before a layer switch (`webLayer.onPrepare`). */
  prepare(token: string): void;
  /** Main shows a message or question in the page (`dialogs.onAsk`). */
  ask(q: ShellQuestion): void;
  /** How often the page said it listens (`dialogs.onAsk`) and what it answered, as `id:index`. */
  dialogReady: number;
  answers: string[];
}

/** The state of a shell that serves its embedded layer and has not checked. */
export const IDLE_WEB_STATE: WebLayerState = {
  state: "idle",
  running: { id: null, version: "1.0.0", source: "embedded" },
};

/** `webLayer: false` stands in for a shell older than the web-layer group. */
export function fakeDesktop(
  opts: { current?: VaultRef | null; webLayer?: boolean; dialogs?: boolean } = {},
): FakeDesktop {
  const askListeners = new Set<(q: ShellQuestion) => void>();
  const listeners = new Set<(f: Frame) => void>();
  const stateListeners = new Set<(s: WebLayerState) => void>();
  const prepareListeners = new Set<(token: string) => void>();
  let webState = IDLE_WEB_STATE;
  const fake: FakeDesktop = {
    webCalls: [],
    setWebState: (s) => {
      webState = s;
      for (const l of [...stateListeners]) l(s);
    },
    prepare: (token) => {
      for (const l of [...prepareListeners]) l(token);
    },
    ask: (q) => {
      for (const l of [...askListeners]) l(q);
    },
    dialogReady: 0,
    answers: [],
    requests: [],
    cancelled: [],
    closed: 0,
    push: (f) => {
      for (const l of [...listeners]) l(f);
    },
    autoReply: (reply) => {
      auto = reply;
    },
    api: undefined as unknown as DesktopApi,
  };
  let auto: ((req: BackendRequest) => unknown) | null = null;
  const hello = {
    sidecarApi: 1,
    version: "0",
    vault: { id: "v", name: "vault", readOnly: false },
    capabilities: { persistent: true },
    limits: { maxReadMany: 100 },
  } as unknown as HelloResult;
  const record = (call: string): Promise<void> => {
    fake.webCalls.push(call);
    return Promise.resolve();
  };
  const webLayer: DesktopWebLayer = {
    state: () => Promise.resolve(webState),
    download: () => record("download"),
    cancel: () => record("cancel"),
    apply: () => record("apply"),
    applyAnyway: () => record("applyAnyway"),
    prepared: (token) => void record(`prepared:${token}`),
    booted: (id) => void record(`booted:${String(id)}`),
    bootFailed: (id) => void record(`bootFailed:${String(id)}`),
    onState: (cb) => {
      stateListeners.add(cb);
      return () => void stateListeners.delete(cb);
    },
    onPrepare: (cb) => {
      prepareListeners.add(cb);
      return () => void prepareListeners.delete(cb);
    },
  };
  fake.api = {
    shellApi: SHELL_API,
    os: "windows",
    info: () => Promise.reject(new Error("unused")),
    vault: {
      current: () => Promise.resolve(opts.current ?? null),
      recent: () => Promise.resolve([]),
      choose: () => Promise.resolve(null),
      openDefault: () => Promise.reject(new Error("unused")),
      open: () => Promise.reject(new Error("unused")),
      forget: () => Promise.resolve(),
      reveal: () => Promise.resolve(),
      onChanged: () => () => undefined,
      onOpening: () => () => undefined,
    },
    backend: {
      open: () => Promise.resolve({ conn: 7, epoch: 1, hello }),
      request: (req) => {
        fake.requests.push(req);
        if (auto) {
          const result = auto(req);
          fake.push({ t: "res", id: req.id, conn: 7, ok: true, result });
        }
      },
      cancel: (id) => {
        fake.cancelled.push(id);
      },
      onFrame: (cb) => {
        listeners.add(cb);
        return () => void listeners.delete(cb);
      },
      close: () => {
        fake.closed++;
        return Promise.resolve();
      },
    },
    window: {
      setAlwaysOnTop: (on) => Promise.resolve(on),
      isAlwaysOnTop: () => Promise.resolve(false),
      focus: () => Promise.resolve(),
      setTitleBarColor: () => Promise.resolve(),
    },
    openExternal: () => Promise.resolve(true),
    saveFile: () => Promise.resolve("cancelled"),
    files: { onOpen: () => () => undefined },
    update: {
      check: () => Promise.resolve(),
      download: () => Promise.resolve(),
      install: () => Promise.resolve(),
      onState: () => () => undefined,
    },
    ...(opts.webLayer === false ? {} : { webLayer }),
    ...(opts.dialogs === false
      ? {}
      : {
          dialogs: {
            onAsk: (cb: (q: ShellQuestion) => void) => {
              askListeners.add(cb);
              fake.dialogReady++;
              return () => void askListeners.delete(cb);
            },
            answer: (id: number, index: number) => {
              fake.answers.push(`${String(id)}:${String(index)}`);
            },
          },
        }),
  };
  return fake;
}
