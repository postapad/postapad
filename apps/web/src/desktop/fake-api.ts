// A scripted stand-in for `window.postapadDesktop`, for unit tests.
import type { HelloResult, HostFrame, SidecarFrame } from "@postapad/sidecar-client";
import { SHELL_API, type BackendRequest } from "@postapad/core";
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
}

export function fakeDesktop(
  opts: { current?: { id: string; name: string; available: boolean } | null } = {},
): FakeDesktop {
  const listeners = new Set<(f: Frame) => void>();
  const fake: FakeDesktop = {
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
  };
  return fake;
}
