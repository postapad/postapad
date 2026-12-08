// Host side of one plugin frame's RPC channel (docs/PLUGINS.md section 5). DOM-free: it works on any MessagePort-like
// object, so unit tests drive it with in-memory ports. Every request from the plugin passes the gate in the spec's
// order (unknown method, permission, params, rate limit, handshake) before the runtime sees it; every answer and every
// host message is size-capped; plugin output is validated. A liveness watchdog removes a frame that stops answering
// pings. It only decides liveness, never the order or the outcome of a data operation.

import {
  checkApiCompatibility,
  checkPluginEvent,
  checkPluginRequest,
  estimateSize,
  HOST_REQUEST_RESULTS,
  isModifierKey,
  MAX_MESSAGE_BYTES,
  PLUGIN_API,
  PLUGIN_EVENTS,
  permissionList,
  RateLimiter,
  RpcEndpoint,
  RpcFailure,
  type ForwardedKey,
  type HelloResult,
  type HostEvents,
  type HostToPlugin,
  type Permission,
  type PluginManifest,
  type PluginToHost,
  type RpcPort,
  type Surface,
  type Theme,
} from "@postapad/plugin-api";

/** Why a frame was stopped. */
export type StopReason =
  /** The host removed it (view closed, plugin disabled). */
  | "closed"
  /** The plugin failed before its handshake (boot error, bad bundle, error before `plugin.hello`). */
  | "failed"
  /** The frame loaded a second document: the plugin navigated it. */
  | "navigated"
  /** Missed too many pings. */
  | "unresponsive"
  /** Reported too many errors. */
  | "errors";

export interface WatchdogOptions {
  /** Time between pings. */
  intervalMs: number;
  /** Unanswered ping intervals in a row after which the frame is stopped. */
  maxMissed: number;
}

/** Repeats `fn` every `ms` until the returned function is called. */
export type Every = (ms: number, fn: () => void) => () => void;

export interface ConnectionOptions {
  /** Validated manifest of the plugin. */
  manifest: PluginManifest;
  /** Permissions in force (requested ∩ granted). */
  permissions: ReadonlySet<Permission>;
  /** Network origins in force. */
  net: ReadonlySet<string>;
  /** What this frame shows. */
  surface: Surface;
  locale(): string;
  theme(): Theme;
  /**
   * The runtime's answer to a request that passed the gate (every method but `plugin.hello`). Throw RpcFailure for an
   * error answer. Without it every such request answers `unavailable`.
   */
  handle?(method: Exclude<keyof PluginToHost, "plugin.hello">, params: unknown): unknown;
  /** The handshake succeeded; the plugin is running. */
  onReady?(hello: HelloResult): void;
  /** A shortcut the plugin did not handle (already validated, never plain typing or a bare modifier). */
  onKey?(key: ForwardedKey): void;
  /** A `plugin.error` event (for logs). */
  onPluginError?(message: string): void;
  /** The connection ended (once). */
  onStop?(reason: StopReason): void;
  /** API version the host speaks (tests). */
  hostApi?: string;
  /** Clock of the rate limiter in milliseconds (tests). */
  now?: () => number;
  /** Liveness watchdog; false turns it off (tests). */
  watchdog?: WatchdogOptions | false;
  /** Timer used by the watchdog (tests). */
  every?: Every;
  /** `plugin.error` events after which a running plugin is stopped. */
  maxErrors?: number;
}

export const DEFAULT_WATCHDOG: WatchdogOptions = { intervalMs: 10_000, maxMissed: 3 };
export const DEFAULT_MAX_ERRORS = 30;

const defaultEvery: Every = (ms, fn) => {
  const t = setInterval(fn, ms);
  return () => {
    clearInterval(t);
  };
};

function tooLarge(value: unknown): boolean {
  return estimateSize(value, MAX_MESSAGE_BYTES + 1) > MAX_MESSAGE_BYTES;
}

export class PluginConnection {
  private readonly endpoint: RpcEndpoint;
  private readonly limiter: RateLimiter;
  private hello: HelloResult | null = null;
  private stopped: StopReason | null = null;
  private errors = 0;
  private missed = 0;
  private pinging = false;
  private stopWatchdog: (() => void) | null = null;

  constructor(
    port: RpcPort,
    private readonly o: ConnectionOptions,
  ) {
    this.limiter = new RateLimiter(o.now ?? Date.now);
    this.endpoint = new RpcEndpoint(port, {
      request: (method, params) => this.onRequest(method, params),
      event: (event, data) => {
        this.onEvent(event, data);
      },
    });
    const wd = o.watchdog ?? DEFAULT_WATCHDOG;
    if (wd) this.stopWatchdog = (o.every ?? defaultEvery)(wd.intervalMs, () => this.tick(wd));
  }

  /** The handshake result, once the plugin called `plugin.hello`. */
  get ready(): HelloResult | null {
    return this.hello;
  }

  get stopReason(): StopReason | null {
    return this.stopped;
  }

  /** Sends a request to the plugin and validates its result (plugin output is untrusted). */
  async request<M extends keyof HostToPlugin>(
    method: M,
    params: HostToPlugin[M]["params"],
  ): Promise<HostToPlugin[M]["result"]> {
    if (this.stopped) throw new RpcFailure("closed");
    if (!this.hello && method !== "ping") throw new RpcFailure("unavailable", "plugin not ready");
    if (tooLarge({ id: 1, method, params })) throw new RpcFailure("too-large", method);
    const result = await this.endpoint.request(method, params);
    const problem = HOST_REQUEST_RESULTS[method](result);
    if (problem) throw new RpcFailure("invalid", problem);
    return result as HostToPlugin[M]["result"];
  }

  /** Sends an event; dropped (false) before the handshake, after a stop, or when it would exceed the size cap. */
  emit<E extends keyof HostEvents>(event: E, data: HostEvents[E]): boolean {
    if (this.stopped || !this.hello || tooLarge({ event, data })) return false;
    this.endpoint.emit(event, data);
    return true;
  }

  /** Ends the connection: pending requests fail with `closed`, the watchdog stops, `onStop` runs once. */
  stop(reason: StopReason = "closed"): void {
    if (this.stopped) return;
    this.stopped = reason;
    this.stopWatchdog?.();
    this.stopWatchdog = null;
    this.endpoint.close();
    this.o.onStop?.(reason);
  }

  private async onRequest(method: string, params: unknown): Promise<unknown> {
    if (this.stopped) throw new RpcFailure("closed");
    const gate = checkPluginRequest(method, params, {
      permissions: this.o.permissions,
      hostApi: this.o.hostApi ?? PLUGIN_API,
    });
    if (!gate.ok) throw new RpcFailure(gate.error.code, gate.error.message);
    if (!this.limiter.take(method, gate.spec.rate)) throw new RpcFailure("rate-limited", method);
    let result: unknown;
    if (method === "plugin.hello") {
      result = this.handshake((params as { api: string }).api);
    } else {
      if (!this.hello) throw new RpcFailure("invalid", "call plugin.hello first");
      if (!this.o.handle) throw new RpcFailure("unavailable", method);
      result = await this.o.handle(method as Exclude<keyof PluginToHost, "plugin.hello">, params);
    }
    if (tooLarge({ id: 1, result: result ?? {} })) throw new RpcFailure("too-large", method);
    return result;
  }

  private handshake(api: string): HelloResult {
    const hostApi = this.o.hostApi ?? PLUGIN_API;
    if (!checkApiCompatibility(api, hostApi).ok) {
      throw new RpcFailure("unsupported", `plugin API ${api}, host ${hostApi}`);
    }
    if (!checkApiCompatibility(this.o.manifest.api, hostApi).ok) {
      throw new RpcFailure("unsupported", `manifest api ${this.o.manifest.api}, host ${hostApi}`);
    }
    const first = !this.hello;
    this.hello = {
      api: hostApi,
      pluginId: this.o.manifest.id,
      version: this.o.manifest.version,
      locale: this.o.locale(),
      permissions: permissionList(this.o.permissions),
      net: [...this.o.net],
      surface: this.o.surface,
      theme: this.o.theme(),
    };
    if (first) this.o.onReady?.(this.hello);
    return this.hello;
  }

  private onEvent(event: string, data: unknown): void {
    if (this.stopped) return;
    // Unknown or malformed plugin events are dropped (spec 5.6).
    if (checkPluginEvent(event, data)) return;
    const spec = PLUGIN_EVENTS[event as keyof typeof PLUGIN_EVENTS];
    if (!this.limiter.take(`event:${event}`, spec.rate)) return;
    if (event === "keys.forward") {
      const key = data as ForwardedKey;
      // A bare modifier is never a shortcut, even when the plugin's SDK forwards one.
      if (this.hello && !isModifierKey(key.key)) this.o.onKey?.(key);
      return;
    }
    const message = (data as { message: string }).message.slice(0, 500);
    this.o.onPluginError?.(message);
    this.errors++;
    // An error before the handshake means the plugin did not start (the boot script reports import failures).
    if (!this.hello) this.stop("failed");
    else if (this.errors >= (this.o.maxErrors ?? DEFAULT_MAX_ERRORS)) this.stop("errors");
  }

  private tick(wd: WatchdogOptions): void {
    if (this.stopped) return;
    if (this.pinging) {
      this.missed++;
      if (this.missed >= wd.maxMissed) this.stop("unresponsive");
      return;
    }
    this.pinging = true;
    this.request("ping", {}).then(
      () => {
        this.pinging = false;
        this.missed = 0;
      },
      () => {
        // An error answer still proves the frame is alive; a closed channel is handled by stop().
        this.pinging = false;
      },
    );
  }
}
