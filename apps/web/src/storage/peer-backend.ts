// `StorageBackend` of a vault on a paired home computer, reached through the relay (remote access through the relay).
// The home computer runs the desktop's embedded server; this device talks to it over the device session it already has
// with that computer (Noise with the pairing record, the relayed or direct link of the M6 manager), on the channels
// `vault-rpc`, `vault-sync`, `vault-awareness` and `vault-policy`. The messages are the server's own (docs/SERVER.md):
// the same `rpc` framing, `hello`/`open`, storage methods and events as a direct connection, so the whole remote backend
// (`RemoteBackend`, the sidecar client on top of it, read-only roles, "outcome unknown" handling) runs unchanged on top
// of `PeerConnection` below.
//
// Access: pairing alone opens nothing. The home computer's server only serves a device that is a member of its vault;
// any other paired device can redeem an owner's invite (`redeem`, the same one-time code as for any server) and is then
// a member with the invite's role. Removing the member on the home computer ends its sessions at the next message.
//
// DOM-free: the device-session manager and the clock are injected (`peer-app.ts` passes the app's), so the connection
// logic is unit-tested over in-memory sessions.
import type { Channel, Off, SessionClock } from "@postapad/protocol";
import {
  DEFAULT_MAX_MESSAGE_BYTES,
  REQUEST_TIMEOUT_MS,
  RPC_CHANNEL,
  SESSION_KEEP_MS,
  RemoteBackend,
  RemoteCallError,
  RemoteServerError,
  RpcPipe,
  parseHello,
  parseOpen,
  type ConnectionState,
  type RemoteConnection,
  type RemoteErrorCode,
  type RpcReply,
  type ServerHello,
  type VaultOpenResult,
} from "./remote-backend";

/** The device-session channel a server channel travels on (a device session has its own `sync` for live note shares). */
export const peerChannelName = (name: string): string => `vault-${name}`;

/** How long the first `hello` may take before the home computer is taken to be unreachable (its bridge may be off). */
export const PEER_HELLO_TIMEOUT_MS = 20_000;
/** How long the first connection may take altogether (rooms, handshake, a relay question on the other side). */
export const PEER_FIRST_TIMEOUT_MS = 90_000;

/** The parts of a device session this module uses (`DeviceSession`). */
export interface PeerDeviceSession {
  readonly session: { channel(name: string): Channel };
  readonly isOpen: boolean;
  onOpen(listener: () => void): Off;
  onEnd(listener: () => void): Off;
  /** Called when the session's state changes (it lost its link, or got one back). */
  onChange(listener: () => void): Off;
  /** Ends the session; the manager then makes a new one. */
  close?(): void;
}

/** The parts of the live-session manager this module uses (`ShareSessions`). */
export interface PeerSessions {
  /** Keeps a session with the device wanted (and started again after it ends) until the returned function runs. */
  want(deviceId: string): () => void;
  /** Calls `fn` for every device session as it is created, before it starts, and for the ones that exist now. */
  onDeviceSession(fn: (deviceId: string, ds: PeerDeviceSession) => void): Off;
}

export interface PeerDeps {
  sessions: PeerSessions;
  clock: SessionClock;
}

export interface PeerConnectionOptions {
  /** A device that is not a member may connect to redeem an invite (`call("redeem", ...)`). */
  allowInvite?: boolean;
}

interface Waiter {
  resolve: () => void;
  reject: (e: Error) => void;
}

/** A member's connection to a paired home: one device session at a time, replaced by the manager after a loss. */
export class PeerConnection implements RemoteConnection {
  private st: ConnectionState = "connecting";
  epoch = 0;
  hello: ServerHello | null = null;
  opened: VaultOpenResult | null = null;
  ended: RemoteErrorCode | null = null;
  private ds: PeerDeviceSession | null = null;
  private pipe: RpcPipe | null = null;
  private ready = false;
  private readying = false;
  private everReady = false;
  private vault: string | null = null;
  private release: (() => void) | null = null;
  private offHook: Off | null = null;
  private offs: Off[] = [];
  private cancelFirst: (() => void) | null = null;
  private cancelHello: (() => void) | null = null;
  private cancelKeep: (() => void) | null = null;
  private firstWaiters: Waiter[] = [];
  private readonly stateListeners = new Set<(s: ConnectionState) => void>();
  private readonly readyListeners = new Set<(epoch: number) => void>();
  private readonly endListeners = new Set<(code: RemoteErrorCode) => void>();
  private readonly eventListeners = new Set<(local: boolean, event: unknown) => void>();

  constructor(
    private readonly deps: PeerDeps,
    readonly deviceId: string,
    private readonly options: PeerConnectionOptions = {},
  ) {}

  get state(): ConnectionState {
    return this.st;
  }

  /** Connects and, with `vault`, opens it. Resolves once the first session is ready. */
  start(vault: string | null): Promise<void> {
    if (this.ended) return Promise.reject(new RemoteServerError(this.ended, "connection closed"));
    if (this.release) return Promise.reject(new Error("the connection was already started"));
    this.vault = vault;
    const done = new Promise<void>((resolve, reject) => {
      this.firstWaiters.push({ resolve, reject });
    });
    this.cancelFirst = this.deps.clock.setTimer(() => {
      this.cancelFirst = null;
      if (!this.everReady) this.finish("unreachable");
    }, PEER_FIRST_TIMEOUT_MS);
    this.offHook = this.deps.sessions.onDeviceSession((id, ds) => {
      if (id === this.deviceId) this.attach(ds);
    });
    this.release = this.deps.sessions.want(this.deviceId);
    return done;
  }

  /** Asks the manager for a session now instead of waiting for its pause (the device came back online). */
  retryNow(): void {
    if (this.ended || !this.release) return;
    const old = this.release;
    this.release = this.deps.sessions.want(this.deviceId);
    old();
  }

  close(): void {
    this.finish("closed");
  }

  /** A server channel (`sync`, `awareness`, `policy`) of the current session, or null while there is none. */
  channel(name: "sync" | "awareness" | "policy"): Channel | null {
    return this.ready && this.ds ? this.ds.session.channel(peerChannelName(name)) : null;
  }

  onState(listener: (s: ConnectionState) => void): Off {
    this.stateListeners.add(listener);
    return () => this.stateListeners.delete(listener);
  }
  onReady(listener: (epoch: number) => void): Off {
    this.readyListeners.add(listener);
    return () => this.readyListeners.delete(listener);
  }
  onEnd(listener: (code: RemoteErrorCode) => void): Off {
    this.endListeners.add(listener);
    return () => this.endListeners.delete(listener);
  }
  onEvent(listener: (local: boolean, event: unknown) => void): Off {
    this.eventListeners.add(listener);
    return () => this.eventListeners.delete(listener);
  }

  /** Calls a server method (`redeem`, ...). Rejects at once while there is no open session. */
  async call(method: string, params: Record<string, unknown> = {}): Promise<unknown> {
    if (this.st !== "open" || !this.pipe)
      throw new RemoteServerError(
        this.ended ?? "unreachable",
        "the home computer cannot be reached",
      );
    const r = await this.pipe.request(method, params);
    if (r.ok) return r.result;
    if (r.error.detail === "outcome-unknown")
      throw new RemoteServerError("outcome-unknown", r.error.message);
    throw new RemoteCallError(r.error.code, r.error.message);
  }

  storageRequest(method: string, params: unknown, done: (r: RpcReply) => void): void {
    if (this.st !== "open" || !this.pipe || !this.ready) {
      done({
        ok: false,
        error: {
          code: "unavailable",
          message: this.ended
            ? "the connection to the home computer is closed"
            : "the home computer cannot be reached",
        },
      });
      return;
    }
    this.pipe.send(method, params, done);
  }

  // ---- sessions ----

  private attach(ds: PeerDeviceSession): void {
    if (this.ended || this.ds === ds) return;
    this.dropSession();
    this.ds = ds;
    this.ready = false;
    this.readying = false;
    // The channel is opened now, before the session starts, so nothing the home computer sends is dropped.
    const pipe = new RpcPipe(
      ds.session.channel(peerChannelName(RPC_CHANNEL)),
      () => this.hello?.maxMessageBytes ?? DEFAULT_MAX_MESSAGE_BYTES,
      (local, event) => {
        if (this.ds === ds && this.ready) for (const l of [...this.eventListeners]) l(local, event);
      },
      {
        clock: this.deps.clock,
        ms: REQUEST_TIMEOUT_MS,
        // No answer in time: end the session so the next one reads back what the request did.
        onTimeout: () => this.resetSession(ds),
      },
    );
    this.pipe = pipe;
    this.offs = [
      ds.onOpen(() => {
        if (this.ds === ds) this.onOpen();
      }),
      ds.onEnd(() => {
        if (this.ds === ds) this.sessionClosed();
      }),
      ds.onChange(() => {
        if (this.ds === ds) this.sessionChanged(ds);
      }),
    ];
    if (ds.isOpen) this.onOpen();
  }

  private dropSession(): void {
    for (const off of this.offs) off();
    this.offs = [];
    this.cancelHello?.();
    this.cancelHello = null;
    this.cancelKeep?.();
    this.cancelKeep = null;
    this.pipe?.failAll();
    this.pipe = null;
    this.ds = null;
    this.ready = false;
    this.readying = false;
  }

  private onOpen(): void {
    if (this.ready) {
      this.setState("open");
      return;
    }
    if (!this.readying) this.becomeReady();
  }

  /** `hello`, then `open` of the bound vault, on a session that just opened. */
  private becomeReady(): void {
    const ds = this.ds;
    const pipe = this.pipe;
    if (!ds || !pipe) return;
    this.readying = true;
    this.cancelHello = this.deps.clock.setTimer(() => {
      this.cancelHello = null;
      if (this.ds === ds && !this.ready && !this.everReady) this.finish("unreachable");
    }, PEER_HELLO_TIMEOUT_MS);
    pipe.send("hello", {}, (r) => {
      if (ds !== this.ds) return;
      this.cancelHello?.();
      this.cancelHello = null;
      const hello = r.ok ? parseHello(r.result) : null;
      if (!hello) {
        this.finish(r.ok ? "incompatible" : "unreachable");
        return;
      }
      if (hello.invite) {
        // Paired, but not a member of the vault: only an invite can change that.
        if (this.options.allowInvite === true) {
          this.hello = hello;
          this.markReady(null);
        } else this.finish("unknown-device");
        return;
      }
      this.hello = hello;
      const vault = this.vault;
      if (vault === null) {
        this.markReady(null);
        return;
      }
      if (!hello.vaults.some((v) => v.id === vault)) {
        this.finish("denied");
        return;
      }
      pipe.send("open", { vault }, (o) => {
        if (ds !== this.ds) return;
        if (!o.ok) {
          this.finish(o.error.code === "denied" ? "denied" : "unreachable");
          return;
        }
        const opened = parseOpen(o.result);
        if (!opened) {
          this.finish("incompatible");
          return;
        }
        this.markReady(opened);
      });
    });
  }

  private markReady(opened: VaultOpenResult | null): void {
    this.ready = true;
    this.readying = false;
    this.everReady = true;
    this.cancelFirst?.();
    this.cancelFirst = null;
    if (opened) this.opened = opened;
    this.epoch++;
    this.setState("open");
    for (const l of [...this.readyListeners]) l(this.epoch);
    const waiters = this.firstWaiters;
    this.firstWaiters = [];
    for (const w of waiters) w.resolve();
  }

  /**
   * The device session lost its link or got one back without ending. While it has none, this connection is
   * "reconnecting" (writes are refused and the offline banner shows); a session that stays down for SESSION_KEEP_MS
   * is ended, which fails what is in flight as "outcome unknown" and asks the manager for a new one.
   */
  private sessionChanged(ds: PeerDeviceSession): void {
    if (this.ended || !this.ready) return;
    if (ds.isOpen) {
      this.cancelKeep?.();
      this.cancelKeep = null;
      this.setState("open");
      return;
    }
    this.setState("reconnecting");
    if (this.cancelKeep) return;
    this.cancelKeep = this.deps.clock.setTimer(() => {
      this.cancelKeep = null;
      if (this.ds !== ds || ds.isOpen) return;
      this.resetSession(ds);
    }, SESSION_KEEP_MS);
  }

  /** Ends a device session that cannot be used; the manager makes a new one and the vault is opened again on it. */
  private resetSession(ds: PeerDeviceSession): void {
    if (this.ds !== ds || this.ended) return;
    ds.close?.();
    if (this.ds === ds) this.sessionClosed();
  }

  private sessionClosed(): void {
    this.dropSession();
    if (this.ended) return;
    if (!this.everReady) {
      this.finish("unreachable");
      return;
    }
    // The manager starts a new device session after a pause (it is told this device wants one).
    this.setState("reconnecting");
  }

  // ---- end ----

  private finish(code: RemoteErrorCode): void {
    if (this.ended) return;
    this.ended = code;
    this.cancelFirst?.();
    this.cancelFirst = null;
    this.dropSession();
    this.offHook?.();
    this.offHook = null;
    this.release?.();
    this.release = null;
    this.setState("closed");
    for (const l of [...this.endListeners]) l(code);
    const waiters = this.firstWaiters;
    this.firstWaiters = [];
    for (const w of waiters)
      w.reject(new RemoteServerError(code, `cannot use the home computer (${code})`));
  }

  private setState(s: ConnectionState): void {
    if (this.st === s || this.st === "closed") return;
    this.st = s;
    for (const l of [...this.stateListeners]) l(s);
  }
}

/** A vault on a paired home computer as a `StorageBackend` (the same backend as for a server). */
export type PeerBackend = RemoteBackend;

/**
 * Connects to a paired home computer as a member, opens `vault` and returns its backend. Rejects with
 * `RemoteServerError` (`unreachable`, `unknown-device` for a paired device that is not a member, `denied`, ...).
 */
export async function openPeerBackend(
  deps: PeerDeps,
  deviceId: string,
  vault: string,
): Promise<PeerBackend> {
  const connection = new PeerConnection(deps, deviceId);
  await connection.start(vault);
  const opened = connection.opened;
  if (!opened) {
    connection.close();
    throw new RemoteServerError("incompatible", "the home computer did not open the vault");
  }
  return new RemoteBackend(connection, opened);
}

export interface JoinPairedHomeOptions {
  /** An owner's invite code (used once, never stored). Without it only the vaults this device already belongs to are found. */
  code?: string;
  /** This device's name as the home computer's member list shows it. */
  name: string;
}

/** The vaults this device is a member of on the paired home computer, with its role in each. */
export async function joinPairedHome(
  deps: PeerDeps,
  deviceId: string,
  o: JoinPairedHomeOptions,
): Promise<Readonly<Record<string, string>>> {
  const connection = new PeerConnection(deps, deviceId, { allowInvite: true });
  await connection.start(null);
  try {
    const hello = connection.hello;
    if (hello?.invite) {
      if (o.code === undefined || o.code.trim() === "")
        throw new RemoteServerError("unknown-device", "this device is not a member of that vault");
      let result: unknown;
      try {
        result = await connection.call("redeem", { code: o.code.trim(), name: o.name });
      } catch (e) {
        if (e instanceof RemoteCallError) {
          switch (e.code) {
            case "invite-rejected":
              throw new RemoteServerError("invite-rejected", "the invite code was not accepted");
            case "not-allowed":
              throw new RemoteServerError("already-member", "this device is already a member");
            case "bad-params":
              throw new RemoteServerError("invalid-input", "the code or the name was refused");
            default:
              throw new RemoteServerError("unreachable", "the invite could not be redeemed");
          }
        }
        throw e;
      }
      const v = (result as { vaults?: unknown } | null)?.vaults;
      if (typeof v !== "object" || v === null)
        throw new RemoteServerError("incompatible", "unexpected answer from the home computer");
      const vaults: Record<string, string> = {};
      for (const [k, role] of Object.entries(v as Record<string, unknown>))
        if (typeof role === "string") vaults[k] = role;
      return vaults;
    }
    const vaults: Record<string, string> = {};
    for (const x of hello?.vaults ?? []) vaults[x.id] = x.role;
    return vaults;
  } finally {
    connection.close();
  }
}
