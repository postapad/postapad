// `StorageBackend` of a vault on a Postapad server (docs/SERVER.md): the storage methods of the server's `rpc` channel,
// over a device session (docs/SESSION.md) on direct WebSocket links. The server's storage methods are the sidecar's,
// with the same params and results, so the sidecar client (`SidecarBackend` + `SidecarLink`) runs on top of a
// transport that carries its requests over the session; this module adds the session, reconnects, the server's own
// methods (hello, open, redeem, members, invites) and hides what remote access does not serve.
//
// Nothing here touches the DOM or the network directly: the link factory, the device crypto, the clock and randomness
// are injected (the app passes `net/server/socket.ts` and the lazily loaded device crypto; tests pass Node ones).
// Secrets (the device's private key, invite codes) never go into a URL, an error message or a log.
//
// Flaky links: a lost link is replaced with backoff (0.5 s x 2^n, at most 30 s, with jitter) and the session
// resumes, so requests in flight are delivered once. When the server no longer has the session (it keeps one without a
// link for 60 s, or it restarted) a new session starts: requests in flight end as "outcome unknown", which the sidecar
// client resolves by reading (never by a blind retry), and listeners get a `reset` event. Requests made while there is
// no open session fail at once with `unavailable` instead of waiting. Timers here only time out and retry; they never
// order operations.
import {
  StorageError,
  type BlobInfo,
  type CreateManyItem,
  type CreateManyOptions,
  type CreateManyResult,
  type CreateOptions,
  type GroupPath,
  type GroupTrashResult,
  type ListBlobsOptions,
  type ListOptions,
  type MutationOptions,
  type NoteRecord,
  type NoteSummary,
  type PutBlobOptions,
  type RestoreRevisionOptions,
  type RestoreRevisionResult,
  type RevisionHistory,
  type RevisionRecord,
  type SaveRevisionOptions,
  type SaveRevisionResult,
  type StorageBackend,
  type StorageCapabilities,
  type StorageErrorCode,
  type StorageListener,
  type Unsubscribe,
  type VaultFileDir,
  type VaultFileName,
  type VaultFileRecord,
  type VaultFileWriteOptions,
  type WriteOptions,
} from "@postapad/core";
import {
  MESSAGE_MAX,
  PeerSession,
  SERVER_API_V,
  WS_DIRECT_CLOSE,
  WsDirectConnectFailed,
  isInitiator,
  pairedHandshakes,
  pairingHandshakes,
  sameFingerprint,
  serverInvitePsk,
  type Channel,
  type CloseReason,
  type Off,
  type ServerInfo,
  type SessionClock,
  type SessionCrypto,
  type SessionState,
  type WsDirectLink,
  type WsDirectOpening,
} from "@postapad/protocol";
import {
  SidecarBackend,
  SidecarLink,
  SidecarStorageError,
  type HelloResult,
  type HostFrame,
  type RequestFrame,
  type RpcTransport,
  type SidecarCapabilities,
  type SidecarFrame,
  type SidecarLimits,
  type WireError,
  type WireEvent,
} from "@postapad/sidecar-client";
import type { DeviceCrypto } from "../share/crypto/loader";

// ---- dependencies ----

/** The parts of the device crypto a server session uses. */
export type RemoteCrypto = Pick<
  DeviceCrypto,
  "sessionHandshake" | "pairingHandshake" | "fingerprint" | "sessionVersion"
>;

export interface RemoteDeps {
  crypto: RemoteCrypto;
  /** Opens one direct link to the server (the address is bound in by the caller; it is configuration). */
  connect(opening: WsDirectOpening): Promise<WsDirectLink>;
  /**
   * The server's public `/v1/info`, for an early "wrong server" answer before the handshake. Optional: the handshake
   * itself stays the guard (the info is not authenticated), and a failed read is ignored.
   */
  fetchInfo?(): Promise<ServerInfo>;
  clock: SessionClock;
  randomBytes(n: number): Uint8Array;
  /** Uniform in [0, 1): reconnect jitter. */
  random(): number;
}

/** This device's Noise key pair: the M6 sharing identity (`share/identity.ts`), reused as the server identity. */
export interface RemoteDevice {
  readonly noisePrivate: Uint8Array;
  readonly noisePublic: Uint8Array;
}

// ---- constants ----

export const RPC_CHANNEL = "rpc";
/** First byte of an `rpc` fragment: more fragments of the same message follow / this is the last one. */
export const RPC_FRAGMENT_MORE = 1;
export const RPC_FRAGMENT_LAST = 0;
const FRAGMENT_DATA_MAX = MESSAGE_MAX - 1;
/** The server's request limit when its `hello` does not say (`limits.max_message_bytes` default). */
export const DEFAULT_MAX_MESSAGE_BYTES = 1 << 20;
/** Largest response this client assembles; bigger ones are dropped. */
const MAX_RESPONSE_BYTES = 256 << 20;
/** Reconnect backoff (design: 0.5 s x 2^n, at most 30 s, with jitter). */
export const RECONNECT_BASE_MS = 500;
export const RECONNECT_MAX_MS = 30_000;
/** The server keeps a session without a link this long; after it a new session is needed. */
export const SESSION_KEEP_MS = 60_000;
/** An invite redemption that has no answer by then is given up (its outcome is unknown). */
export const REDEEM_TIMEOUT_MS = 30_000;
/**
 * A storage request with no answer by then ends as "outcome unknown" (the link may have taken it and lost the answer):
 * the caller reads back instead of waiting forever. Generous, because a large attachment is one request.
 */
export const REQUEST_TIMEOUT_MS = 120_000;

// ---- errors ----

/** Why a connection to a server ended for good, or why an attempt failed. */
export type RemoteErrorCode =
  /** No link could be opened, or it closed before the session opened. */
  | "unreachable"
  /** The server refused for its limits (too many attempts or sessions). */
  | "rate-limited"
  /** This device is not a member of the server (close 4401). */
  | "unknown-device"
  /** This device was removed while connected (close 4403). */
  | "removed"
  /** The server refused the opening message (close 4400). */
  | "bad-opening"
  /** The server's key or fingerprint is not the one expected. */
  | "wrong-server"
  /** The server speaks another API or protocol version. */
  | "incompatible"
  /** The invite code is unknown, expired or used. */
  | "invite-rejected"
  /** This device is already a member; connect instead of redeeming. */
  | "already-member"
  /** This device is not a member of that vault (or lost it). */
  | "denied"
  /** A name, person or code the server refused before checking anything. */
  | "invalid-input"
  /** The link was lost before the answer; the request may or may not have happened. */
  | "outcome-unknown"
  /** Closed by this device. */
  | "closed";

export class RemoteServerError extends Error {
  constructor(
    readonly code: RemoteErrorCode,
    message: string,
  ) {
    super(message);
    this.name = "RemoteServerError";
  }
}

/** A server method answered with an error (`code` is the server's code, docs/SERVER.md section 5.6). */
export class RemoteCallError extends Error {
  constructor(
    readonly code: string,
    message: string,
  ) {
    super(message);
    this.name = "RemoteCallError";
  }
}

/** A storage call on a remote vault that could not reach the server; `reason` says why. */
export class RemoteStorageError extends StorageError {
  constructor(
    code: StorageErrorCode,
    message: string,
    readonly reason: "offline" | RemoteErrorCode,
  ) {
    super(code, message);
  }
}

// ---- rpc framing (docs/SERVER.md section 5.1) ----

const encoder = new TextEncoder();
const decoder = new TextDecoder("utf-8", { fatal: true });

/** Splits one message into `rpc` fragments, each one session message. */
export function fragmentRpc(message: Uint8Array): Uint8Array[] {
  const out: Uint8Array[] = [];
  let at = 0;
  do {
    const n = Math.min(FRAGMENT_DATA_MAX, message.length - at);
    const f = new Uint8Array(n + 1);
    f[0] = at + n < message.length ? RPC_FRAGMENT_MORE : RPC_FRAGMENT_LAST;
    f.set(message.subarray(at, at + n), 1);
    out.push(f);
    at += n;
  } while (at < message.length);
  return out;
}

/** Joins the fragments of one direction (the channel is ordered and reliable). */
export class RpcReassembler {
  private parts: Uint8Array[] = [];
  private size = 0;
  private overflow = false;

  constructor(private readonly max: number) {}

  /** A whole message, `"too-large"`, `"bad-fragment"`, or null while more fragments are due. */
  push(fragment: Uint8Array): Uint8Array | "too-large" | "bad-fragment" | null {
    const kind = fragment[0];
    if (kind !== RPC_FRAGMENT_MORE && kind !== RPC_FRAGMENT_LAST) return "bad-fragment";
    const data = fragment.subarray(1);
    if (!this.overflow) {
      if (this.size + data.length > this.max) {
        this.overflow = true;
        this.parts = [];
        this.size = 0;
      } else {
        this.parts.push(data.slice());
        this.size += data.length;
      }
    }
    if (kind === RPC_FRAGMENT_MORE) return null;
    if (this.overflow) {
      this.overflow = false;
      return "too-large";
    }
    const out = new Uint8Array(this.size);
    let at = 0;
    for (const p of this.parts) {
      out.set(p, at);
      at += p.length;
    }
    this.parts = [];
    this.size = 0;
    return out;
  }
}

interface WireErrorLike {
  readonly code: string;
  readonly message: string;
  readonly currentRev?: string | null;
  readonly detail?: string;
}

export type RpcReply =
  | { readonly ok: true; readonly result: unknown }
  | { readonly ok: false; readonly error: WireErrorLike };

function parseError(v: unknown): WireErrorLike {
  if (typeof v === "object" && v !== null) {
    const e = v as Record<string, unknown>;
    if (typeof e.code === "string" && typeof e.message === "string") {
      return {
        code: e.code,
        message: e.message,
        ...(typeof e.currentRev === "string" || e.currentRev === null
          ? { currentRev: e.currentRev }
          : {}),
        ...(typeof e.detail === "string" ? { detail: e.detail } : {}),
      };
    }
  }
  return { code: "internal", message: "malformed error from the server" };
}

const LOST: WireErrorLike = {
  code: "unavailable",
  message: "the connection to the server was lost",
  detail: "outcome-unknown",
};

/**
 * Requests and answers on one session's `rpc` channel. Answers are matched by id and handed over synchronously, in
 * arrival order, so a request's storage events (sent first by the server) are always delivered before its answer.
 */
export class RpcPipe {
  private nextId = 1;
  private readonly pending = new Map<number, { done: (r: RpcReply) => void; cancel: () => void }>();
  private readonly incoming = new RpcReassembler(MAX_RESPONSE_BYTES);
  private readonly off: Off;

  constructor(
    private readonly channel: Channel,
    private readonly maxRequest: () => number,
    private readonly onEvent: (local: boolean, event: unknown) => void,
    /** Gives every request a bounded wait; without it a request waits for its answer or for `failAll`. */
    private readonly timeout?: { clock: SessionClock; ms: number; onTimeout?: () => void },
  ) {
    this.off = channel.onMessage((m) => {
      this.receive(m);
    });
  }

  /** Sends a request; `done` is called exactly once (with `outcome-unknown` when the session ends first). */
  send(method: string, params: unknown, done: (r: RpcReply) => void): void {
    const id = this.nextId++;
    const bytes = encoder.encode(JSON.stringify({ id, method, params }));
    if (bytes.length > this.maxRequest()) {
      done({
        ok: false,
        error: { code: "too-large", message: "the request is over the server's limit" },
      });
      return;
    }
    const cancel = this.timeout
      ? this.timeout.clock.setTimer(() => {
          // The answer may still be on its way (or lost): a late one is ignored, and the caller reads back.
          if (!this.pending.delete(id)) return;
          done({ ok: false, error: LOST });
          // The storage client reads back after a new session; an unanswered request means this one is not usable.
          this.timeout?.onTimeout?.();
        }, this.timeout.ms)
      : () => undefined;
    this.pending.set(id, { done, cancel });
    for (const f of fragmentRpc(bytes)) {
      // Acknowledgement is not the answer; a session that closes fails every request in `failAll`.
      this.channel.send(f).catch(() => undefined);
    }
  }

  request(method: string, params: unknown): Promise<RpcReply> {
    return new Promise((resolve) => {
      this.send(method, params, resolve);
    });
  }

  /** Ends every request still waiting with `error` and stops listening. */
  failAll(error: WireErrorLike = LOST): void {
    this.off();
    const waiting = [...this.pending.values()];
    this.pending.clear();
    for (const w of waiting) {
      w.cancel();
      w.done({ ok: false, error });
    }
  }

  private receive(fragment: Uint8Array): void {
    const whole = this.incoming.push(fragment);
    if (whole === null || typeof whole === "string") return;
    let msg: unknown;
    try {
      msg = JSON.parse(decoder.decode(whole));
    } catch {
      return;
    }
    if (typeof msg !== "object" || msg === null) return;
    const m = msg as Record<string, unknown>;
    if (m.t === "evt") {
      if (typeof m.event === "object" && m.event !== null)
        this.onEvent(m.origin === "local", m.event);
      return;
    }
    if (m.t !== "res" || typeof m.id !== "number") return;
    const waiting = this.pending.get(m.id);
    if (!waiting) return;
    this.pending.delete(m.id);
    waiting.cancel();
    waiting.done(
      m.ok === true ? { ok: true, result: m.result } : { ok: false, error: parseError(m.error) },
    );
  }
}

function sessionCrypto(c: RemoteCrypto): SessionCrypto {
  return {
    Handshake: {
      session: (i, local, remote) => c.sessionHandshake(i, local, remote),
      pairing: (i, local, psk) => c.pairingHandshake(i, local, psk),
    },
    fingerprint: (k) => c.fingerprint(k),
    sessionVersion: () => c.sessionVersion(),
  };
}

const sameKey = (a: Uint8Array, b: Uint8Array): boolean =>
  a.length === b.length && a.every((x, i) => x === b[i]);

// ---- server info ----

/**
 * Checks a server's `/v1/info` before anything is sent to it: the versions this client speaks, the fingerprint
 * computed here from the public key (the server's own `fingerprint` field is not trusted), and, when the user has one
 * (from the invite), that it is the same. Returns the key to pin.
 */
export function checkServerInfo(
  info: ServerInfo,
  crypto: Pick<RemoteCrypto, "fingerprint" | "sessionVersion">,
  expectedFingerprint?: string,
): { publicKey: Uint8Array; fingerprint: string } {
  if (info.serverApi !== SERVER_API_V || info.protocolV !== crypto.sessionVersion())
    throw new RemoteServerError("incompatible", "the server speaks another version");
  const fingerprint = crypto.fingerprint(info.publicKey);
  if (!sameFingerprint(fingerprint, info.fingerprint))
    throw new RemoteServerError("wrong-server", "the server's fingerprint does not match its key");
  if (expectedFingerprint !== undefined && !sameFingerprint(fingerprint, expectedFingerprint))
    throw new RemoteServerError("wrong-server", "the server's fingerprint is not the expected one");
  return { publicKey: info.publicKey, fingerprint };
}

function closeError(code: number | null): RemoteErrorCode | null {
  switch (code) {
    case WS_DIRECT_CLOSE.unknownDevice:
      return "unknown-device";
    case WS_DIRECT_CLOSE.removed:
      return "removed";
    case WS_DIRECT_CLOSE.badOpening:
      return "bad-opening";
    default:
      return null;
  }
}

function connectError(e: unknown): RemoteServerError {
  if (e instanceof WsDirectConnectFailed) {
    if (e.code === WS_DIRECT_CLOSE.limited)
      return new RemoteServerError("rate-limited", "the server is busy; try again later");
    const fatal = closeError(e.code);
    if (fatal) return new RemoteServerError(fatal, `the server refused this device (${fatal})`);
  }
  return new RemoteServerError("unreachable", "the server cannot be reached");
}

// ---- invites ----

export interface RedeemOptions {
  /** The server key pinned from `checkServerInfo`. */
  serverPublic: Uint8Array;
  /** The invite code as typed (`XXXXX-XXXXX`; case and separators do not matter). Never logged. */
  code: string;
  /** This device's name as the server shows it (at most 100 bytes). */
  name: string;
  /** The person this device belongs to (at most 100 bytes). */
  person?: string;
}

export interface RedeemResult {
  /** This device's id on the server. */
  readonly deviceId: string;
  /** The vaults this device is a member of now, with its role in each. */
  readonly vaults: Readonly<Record<string, string>>;
}

/**
 * Redeems a one-time invite (docs/SERVER.md section 2.3): one link with the invite opening, Noise `XXpsk3` bound to
 * the pinned server key, then `redeem` inside the encrypted session. Afterwards this device is a member and connects
 * with `openRemoteBackend`. One code per attempt; a rejected code ends the attempt with `invite-rejected`.
 * `outcome-unknown` means the link was lost before the answer: connecting as a member tells whether it worked.
 */
export async function redeemServerInvite(
  deps: RemoteDeps,
  device: RemoteDevice,
  o: RedeemOptions,
): Promise<RedeemResult> {
  const psk = await serverInvitePsk(o.serverPublic);
  const crypto = sessionCrypto(deps.crypto);
  const session = new PeerSession({
    initiator: true,
    handshake: pairingHandshakes(crypto, device.noisePrivate, psk),
    crypto,
    clock: deps.clock,
    sessionId: deps.randomBytes(16),
  });
  const pipe = new RpcPipe(
    session.channel(RPC_CHANNEL),
    () => DEFAULT_MAX_MESSAGE_BYTES,
    () => undefined,
  );
  let link: WsDirectLink;
  try {
    link = await deps.connect({ kind: "invite" });
  } catch (e) {
    session.close();
    throw connectError(e);
  }
  let cancelTimer: (() => void) | null = null;
  try {
    return await new Promise<RedeemResult>((resolve, reject) => {
      let settled = false;
      const settle = (f: () => void): void => {
        if (settled) return;
        settled = true;
        f();
      };
      const fail = (code: RemoteErrorCode, message: string): void => {
        settle(() => {
          reject(new RemoteServerError(code, message));
        });
      };
      cancelTimer = deps.clock.setTimer(() => {
        fail("outcome-unknown", "the server did not answer in time");
      }, REDEEM_TIMEOUT_MS);
      let opened = false;
      link.onClose(() => {
        if (!opened) {
          const fatal = closeError(link.closeCode);
          if (link.closeCode === WS_DIRECT_CLOSE.limited)
            fail("rate-limited", "too many invite attempts; try again later");
          else if (fatal) fail(fatal, `the server refused the link (${fatal})`);
          else fail("wrong-server", "the secure link to the server could not be set up");
        } else {
          fail("outcome-unknown", "the connection to the server was lost");
        }
      });
      session.onState((state) => {
        if (state !== "open" || opened) return;
        opened = true;
        const remote = session.remoteStatic;
        if (!remote || !sameKey(remote, o.serverPublic)) {
          fail("wrong-server", "the server's key is not the expected one");
          return;
        }
        const params: Record<string, string> = { code: o.code.trim(), name: o.name };
        if (o.person !== undefined) params.person = o.person;
        pipe.send("redeem", params, (r) => {
          if (r.ok) {
            const v = r.result as { deviceId?: unknown; vaults?: unknown } | null;
            if (
              typeof v?.deviceId !== "string" ||
              typeof v.vaults !== "object" ||
              v.vaults === null
            ) {
              fail("incompatible", "unexpected answer from the server");
              return;
            }
            const vaults: Record<string, string> = {};
            for (const [k, role] of Object.entries(v.vaults as Record<string, unknown>))
              if (typeof role === "string") vaults[k] = role;
            settle(() => {
              resolve({ deviceId: v.deviceId as string, vaults });
            });
            return;
          }
          switch (r.error.code) {
            case "invite-rejected":
              fail("invite-rejected", "the invite code is unknown, expired or already used");
              return;
            case "not-allowed":
              fail("already-member", "this device is already a member of the server");
              return;
            case "bad-params":
              fail("invalid-input", "the server refused the name or the code's form");
              return;
            default:
              fail(
                r.error.detail === "outcome-unknown" ? "outcome-unknown" : "unreachable",
                "the invite could not be redeemed",
              );
          }
        });
      });
      session.onClose(() => {
        fail("outcome-unknown", "the session with the server ended");
      });
      session.attach(link);
    });
  } finally {
    (cancelTimer as (() => void) | null)?.();
    pipe.failAll();
    session.close();
    link.close();
  }
}

// ---- the member connection ----

export type VaultRole = "owner" | "editor" | "viewer";
export type ConnectionState = "connecting" | "open" | "reconnecting" | "closed";

/** The `hello` answer (docs/SERVER.md section 5.3). */
export interface ServerHello {
  readonly serverApi: number;
  readonly protocolV: number;
  readonly fingerprint: string;
  readonly deviceId: string | null;
  readonly name: string | null;
  readonly invite: boolean;
  readonly vaults: readonly { readonly id: string; readonly role: VaultRole }[];
  readonly vault: string | null;
  /** The server's largest `rpc` request; older servers do not say (then the default is assumed). */
  readonly maxMessageBytes: number;
}

/** The `open` answer. */
export interface VaultOpenResult {
  readonly vault: string;
  readonly role: VaultRole;
  readonly mode: string;
  readonly readOnly: boolean;
  readonly capabilities: SidecarCapabilities;
  readonly limits: SidecarLimits;
}

const ROLES: readonly string[] = ["owner", "editor", "viewer"];

export function parseHello(v: unknown): ServerHello | null {
  if (typeof v !== "object" || v === null) return null;
  const h = v as Record<string, unknown>;
  if (typeof h.serverApi !== "number" || typeof h.protocolV !== "number") return null;
  if (!Array.isArray(h.vaults)) return null;
  const vaults: { id: string; role: VaultRole }[] = [];
  for (const x of h.vaults as unknown[]) {
    const e = x as { id?: unknown; role?: unknown } | null;
    if (typeof e?.id === "string" && typeof e.role === "string" && ROLES.includes(e.role))
      vaults.push({ id: e.id, role: e.role as VaultRole });
  }
  const max = h.maxMessageBytes;
  return {
    serverApi: h.serverApi,
    protocolV: h.protocolV,
    fingerprint: typeof h.fingerprint === "string" ? h.fingerprint : "",
    deviceId: typeof h.deviceId === "string" ? h.deviceId : null,
    name: typeof h.name === "string" ? h.name : null,
    invite: h.invite === true,
    vaults,
    vault: typeof h.vault === "string" ? h.vault : null,
    maxMessageBytes:
      typeof max === "number" && Number.isSafeInteger(max) && max >= 1024
        ? max
        : DEFAULT_MAX_MESSAGE_BYTES,
  };
}

export function parseOpen(v: unknown): VaultOpenResult | null {
  if (typeof v !== "object" || v === null) return null;
  const o = v as Record<string, unknown>;
  if (
    typeof o.vault !== "string" ||
    typeof o.role !== "string" ||
    !ROLES.includes(o.role) ||
    typeof o.capabilities !== "object" ||
    o.capabilities === null ||
    typeof o.limits !== "object" ||
    o.limits === null
  ) {
    return null;
  }
  return {
    vault: o.vault,
    role: o.role as VaultRole,
    mode: typeof o.mode === "string" ? o.mode : "co-edit",
    readOnly: o.readOnly === true,
    capabilities: o.capabilities as SidecarCapabilities,
    limits: o.limits as SidecarLimits,
  };
}

/**
 * What `RemoteBackend` needs from a connection: a server connection (`ServerConnection`) or a paired home reached through
 * the relay (`peer-backend.ts`). The vault's storage calls and events travel on its `rpc` channel.
 */
export interface RemoteConnection {
  readonly state: ConnectionState;
  /** Counts sessions that became ready (more than 1 means a new session after a loss). */
  readonly epoch: number;
  readonly opened: VaultOpenResult | null;
  readonly ended: RemoteErrorCode | null;
  onState(listener: (s: ConnectionState) => void): Off;
  onReady(listener: (epoch: number) => void): Off;
  onEnd(listener: (code: RemoteErrorCode) => void): Off;
  onEvent(listener: (local: boolean, event: unknown) => void): Off;
  storageRequest(method: string, params: unknown, done: (r: RpcReply) => void): void;
  retryNow(): void;
  close(): void;
}

interface Waiter {
  resolve: () => void;
  reject: (e: Error) => void;
}

/**
 * A member's connection to one server: one device session at a time, its links, reconnects and the bound vault. The
 * live-sync runtime may use the same session's other channels (`sync`, `awareness`, `policy`) through `channel()` and
 * re-subscribe on `onReady` (a new session after the old one was lost).
 */
export class ServerConnection implements RemoteConnection {
  private st: ConnectionState = "connecting";
  /** Counts sessions that became ready (hello done and the vault opened). */
  epoch = 0;
  hello: ServerHello | null = null;
  opened: VaultOpenResult | null = null;
  ended: RemoteErrorCode | null = null;
  private session: PeerSession | null = null;
  private pipe: RpcPipe | null = null;
  private ready = false;
  private readying = false;
  private everReady = false;
  private link: WsDirectLink | null = null;
  private dialing = false;
  private attempt = 0;
  private cancelRetry: (() => void) | null = null;
  private cancelKeep: (() => void) | null = null;
  private vault: string | null = null;
  private firstWaiters: Waiter[] = [];
  private readonly stateListeners = new Set<(s: ConnectionState) => void>();
  private readonly readyListeners = new Set<(epoch: number) => void>();
  private readonly endListeners = new Set<(code: RemoteErrorCode) => void>();
  private readonly eventListeners = new Set<(local: boolean, event: unknown) => void>();
  private readonly crypto: SessionCrypto;

  constructor(
    private readonly deps: RemoteDeps,
    private readonly device: RemoteDevice,
    readonly serverPublic: Uint8Array,
  ) {
    this.crypto = sessionCrypto(deps.crypto);
  }

  get state(): ConnectionState {
    return this.st;
  }

  /**
   * Connects and, with `vault`, opens it. Resolves once the first session is ready. Rejects with `RemoteServerError`
   * when the first attempt fails (then the connection is closed); later losses are retried on their own.
   */
  start(vault: string | null): Promise<void> {
    if (this.ended) return Promise.reject(new RemoteServerError(this.ended, "connection closed"));
    if (this.session || this.everReady)
      return Promise.reject(new Error("the connection was already started"));
    this.vault = vault;
    const done = new Promise<void>((resolve, reject) => {
      this.firstWaiters.push({ resolve, reject });
    });
    this.newSession();
    this.dial();
    return done;
  }

  /** Tries to reconnect now instead of waiting for the backoff (e.g. the device came back online). */
  retryNow(): void {
    if (this.ended || this.link || this.dialing) return;
    this.cancelRetry?.();
    this.cancelRetry = null;
    this.attempt = 0;
    this.dial();
  }

  /** Ends the session (a `close` frame when a link is up) and stops reconnecting. */
  close(): void {
    this.finish("closed");
  }

  /** A channel of the current session (`sync`, `awareness`, `policy`), or null while there is none. */
  channel(name: string): Channel | null {
    if (name === RPC_CHANNEL) throw new RangeError("the rpc channel belongs to the connection");
    return this.ready && this.session ? this.session.channel(name) : null;
  }

  /** Session state details for status displays: `direct` path and the current link kind. */
  get sessionState(): SessionState | null {
    return this.session?.state ?? null;
  }

  onState(listener: (s: ConnectionState) => void): Off {
    this.stateListeners.add(listener);
    return () => this.stateListeners.delete(listener);
  }
  /** A session became ready (`epoch` grows by one each time; more than 1 means a new session after a loss). */
  onReady(listener: (epoch: number) => void): Off {
    this.readyListeners.add(listener);
    return () => this.readyListeners.delete(listener);
  }
  /** The connection ended for good. */
  onEnd(listener: (code: RemoteErrorCode) => void): Off {
    this.endListeners.add(listener);
    return () => this.endListeners.delete(listener);
  }
  /** Storage events of the bound vault (`local`: caused by this session). */
  onEvent(listener: (local: boolean, event: unknown) => void): Off {
    this.eventListeners.add(listener);
    return () => this.eventListeners.delete(listener);
  }

  /** Calls a server method (`invites.create`, `members.list`, ...). Rejects at once while there is no open session. */
  async call(method: string, params: Record<string, unknown> = {}): Promise<unknown> {
    if (this.st !== "open" || !this.pipe)
      throw new RemoteServerError(this.ended ?? "unreachable", "the server cannot be reached");
    const r = await this.pipe.request(method, params);
    if (r.ok) return r.result;
    if (r.error.detail === "outcome-unknown")
      throw new RemoteServerError("outcome-unknown", r.error.message);
    throw new RemoteCallError(r.error.code, r.error.message);
  }

  /** @internal The storage transport. Answers synchronously when there is no open session. */
  storageRequest(method: string, params: unknown, done: (r: RpcReply) => void): void {
    if (this.st !== "open" || !this.pipe || !this.ready) {
      done({
        ok: false,
        error: {
          code: "unavailable",
          message: this.ended
            ? "the connection to the server is closed"
            : "the server cannot be reached",
        },
      });
      return;
    }
    this.pipe.send(method, params, done);
  }

  // ---- sessions ----

  private newSession(): void {
    const s = new PeerSession({
      initiator: isInitiator(this.device.noisePublic, this.serverPublic),
      handshake: pairedHandshakes(this.crypto, this.device.noisePrivate, this.serverPublic),
      crypto: this.crypto,
      clock: this.deps.clock,
      sessionId: this.deps.randomBytes(16),
    });
    this.session = s;
    this.ready = false;
    this.readying = false;
    this.pipe = new RpcPipe(
      s.channel(RPC_CHANNEL),
      () => this.hello?.maxMessageBytes ?? DEFAULT_MAX_MESSAGE_BYTES,
      (local, event) => {
        if (this.session === s && this.ready)
          for (const l of [...this.eventListeners]) l(local, event);
      },
      {
        clock: this.deps.clock,
        ms: REQUEST_TIMEOUT_MS,
        // No answer in time: end the session so the next one reads back what the request did.
        onTimeout: () => {
          if (this.session === s) s.close();
        },
      },
    );
    s.onState((state) => {
      if (this.session === s) this.onSessionState(state);
    });
    s.onClose((reason) => {
      if (this.session === s) this.sessionClosed(reason);
    });
  }

  private onSessionState(state: SessionState): void {
    if (state === "open") {
      this.cancelKeep?.();
      this.cancelKeep = null;
      this.attempt = 0;
      if (this.ready) this.setState("open");
      else if (!this.readying) this.becomeReady();
    } else if (state === "reconnecting") {
      if (this.ready) this.setState("reconnecting");
      this.startKeep();
    }
  }

  /** `hello`, then `open` of the bound vault, on a session that just opened. */
  private becomeReady(): void {
    const s = this.session;
    const pipe = this.pipe;
    if (!s || !pipe) return;
    this.readying = true;
    pipe.send("hello", {}, (r) => {
      if (s !== this.session) return;
      const hello = r.ok ? parseHello(r.result) : null;
      if (!hello) {
        this.finish(r.ok ? "incompatible" : "unreachable");
        return;
      }
      if (hello.invite) {
        this.finish("unknown-device");
        return;
      }
      if (hello.serverApi !== SERVER_API_V) {
        this.finish("incompatible");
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
        if (s !== this.session) return;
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
    if (opened) this.opened = opened;
    this.epoch++;
    this.setState(this.session?.state === "open" ? "open" : "reconnecting");
    for (const l of [...this.readyListeners]) l(this.epoch);
    const waiters = this.firstWaiters;
    this.firstWaiters = [];
    for (const w of waiters) w.resolve();
  }

  private sessionClosed(reason: CloseReason): void {
    this.cancelKeep?.();
    this.cancelKeep = null;
    const pipe = this.pipe;
    this.session = null;
    this.pipe = null;
    this.ready = false;
    this.readying = false;
    const link = this.link;
    this.link = null;
    link?.close();
    pipe?.failAll();
    if (this.ended) return;
    if (reason === "bad-version") {
      this.finish("incompatible");
      return;
    }
    if (!this.everReady) {
      this.finish("unreachable");
      return;
    }
    // The server lost the session (restart, or kept it no longer): start a new one on a new link.
    this.setState("reconnecting");
    this.newSession();
    this.scheduleRetry();
  }

  /** A session without a link is given up when the server has surely dropped it. */
  private startKeep(): void {
    if (this.cancelKeep) return;
    this.cancelKeep = this.deps.clock.setTimer(() => {
      this.cancelKeep = null;
      const s = this.session;
      if (s && s.state !== "open") s.close();
    }, SESSION_KEEP_MS);
  }

  // ---- links ----

  private dial(): void {
    if (this.ended || this.dialing || this.link || !this.session) return;
    this.cancelRetry?.();
    this.cancelRetry = null;
    this.dialing = true;
    const session = this.session;
    this.deps.connect({ kind: "member", publicKey: this.device.noisePublic }).then(
      (link) => {
        this.dialing = false;
        if (this.ended || session !== this.session) {
          link.close();
          if (!this.ended) this.dial();
          return;
        }
        this.link = link;
        link.onClose(() => {
          if (link !== this.link) return;
          this.link = null;
          this.linkFailed(link.closeCode);
        });
        try {
          session.attach(link);
        } catch {
          // The handshake could not be set up (bad local key): nothing will ever work.
          this.finish("wrong-server");
        }
      },
      (e: unknown) => {
        this.dialing = false;
        if (this.ended) return;
        const err = connectError(e);
        if (err.code === "unreachable" || err.code === "rate-limited") {
          if (this.everReady) this.scheduleRetry();
          else this.finish(err.code);
        } else {
          this.finish(err.code);
        }
      },
    );
  }

  private linkFailed(code: number | null): void {
    if (this.ended) return;
    const fatal = closeError(code);
    if (fatal) {
      this.finish(fatal);
      return;
    }
    if (!this.everReady) {
      // Before the first session: a failed handshake most likely means another server key than the pinned one.
      this.finish(
        code === WS_DIRECT_CLOSE.limited
          ? "rate-limited"
          : code === WS_DIRECT_CLOSE.secureLink
            ? "wrong-server"
            : "unreachable",
      );
      return;
    }
    this.scheduleRetry();
  }

  private scheduleRetry(): void {
    if (this.ended || this.cancelRetry || this.dialing || this.link) return;
    const base = Math.min(RECONNECT_MAX_MS, RECONNECT_BASE_MS * 2 ** this.attempt);
    const delay = base / 2 + (base / 2) * this.deps.random();
    this.attempt = Math.min(this.attempt + 1, 16);
    this.cancelRetry = this.deps.clock.setTimer(() => {
      this.cancelRetry = null;
      this.dial();
    }, delay);
  }

  // ---- end ----

  private finish(code: RemoteErrorCode): void {
    if (this.ended) return;
    this.ended = code;
    this.cancelRetry?.();
    this.cancelRetry = null;
    this.cancelKeep?.();
    this.cancelKeep = null;
    const s = this.session;
    const pipe = this.pipe;
    const link = this.link;
    this.session = null;
    this.pipe = null;
    this.link = null;
    this.ready = false;
    // A local close sends the session's `close` frame on the link that is up, then closes it.
    s?.close();
    link?.close();
    pipe?.failAll();
    this.setState("closed");
    for (const l of [...this.endListeners]) l(code);
    const waiters = this.firstWaiters;
    this.firstWaiters = [];
    for (const w of waiters)
      w.reject(new RemoteServerError(code, `cannot use the server (${code})`));
  }

  private setState(s: ConnectionState): void {
    if (this.st === s || this.st === "closed") return;
    this.st = s;
    for (const l of [...this.stateListeners]) l(s);
  }
}

// ---- the sidecar client's transport over the connection ----

const CONN = 1;

/** Carries the sidecar client's frames over the server's `rpc` channel. */
class RemoteTransport implements RpcTransport {
  private readonly listeners = new Set<(frame: SidecarFrame | HostFrame) => void>();
  private readonly offs: Off[];

  constructor(private readonly connection: RemoteConnection) {
    this.offs = [
      // A new session after a loss: the sidecar client counts a restart, tells listeners `reset` and resolves
      // the unknown outcomes of writes in flight by reading.
      connection.onReady((epoch) => {
        this.emit({ t: "link", state: "up", epoch });
      }),
      connection.onEnd(() => {
        this.emit({ t: "link", state: "dead", epoch: connection.epoch });
      }),
      connection.onEvent((local, event) => {
        if (typeof (event as { kind?: unknown }).kind !== "string") return;
        this.emit({ t: "evt", cause: local ? CONN : 0, event: event as WireEvent });
      }),
    ];
  }

  send(frame: RequestFrame): void {
    this.connection.storageRequest(frame.method, frame.params, (r) => {
      this.emit(
        r.ok
          ? { t: "res", id: frame.id, conn: frame.conn, ok: true, result: r.result }
          : { t: "res", id: frame.id, conn: frame.conn, ok: false, error: r.error as WireError },
      );
    });
  }

  /** The server cannot cancel a request; it ends with its normal answer. */
  cancel(): void {
    // nothing to do
  }

  onFrame(listener: (frame: SidecarFrame | HostFrame) => void): () => void {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  }

  dispose(): void {
    for (const off of this.offs) off();
    this.listeners.clear();
  }

  private emit(frame: SidecarFrame | HostFrame): void {
    for (const l of [...this.listeners]) l(frame);
  }
}

// ---- the backend ----

/**
 * What a remote vault offers: the server's own capabilities minus what remote access does not serve (text search,
 * foreign files, the ledger, bulk attachment listing) and minus "folders the user can see" (they are on the server).
 */
export function remoteCapabilities(server: StorageCapabilities): StorageCapabilities {
  return {
    kind: "remote",
    persistent: server.persistent,
    folders: false,
    fileNames: server.fileNames,
    blobs: server.blobs,
    externalChanges: true,
    vaultFiles: server.vaultFiles,
    revisions: server.revisions,
    ledger: false,
  };
}

function remap(e: unknown): unknown {
  if (e instanceof SidecarStorageError && (e.wireCode as string) === "denied") {
    // A viewer's write, or a note an owner blocked: the vault is read-only for this device.
    return new SidecarStorageError("read-only", e.message, e.wireCode, e.detail, e.currentRev);
  }
  return e;
}

/**
 * A vault on a Postapad server as a `StorageBackend`. Only the methods the server serves are present (no
 * `listAllBlobs`, no ledger); `capabilities` hides the rest. Calls made while the server cannot be reached reject with
 * `RemoteStorageError` (`unavailable`, reason `offline` or why the connection ended).
 */
export class RemoteBackend implements StorageBackend {
  readonly capabilities: StorageCapabilities;
  private readonly inner: SidecarBackend;
  private readonly link: SidecarLink;
  private readonly transport: RemoteTransport;
  private closed = false;

  constructor(
    readonly connection: RemoteConnection,
    opened: VaultOpenResult,
  ) {
    this.capabilities = remoteCapabilities(opened.capabilities);
    const hello: HelloResult = {
      sidecarApi: SERVER_API_V,
      version: "server",
      vault: {
        id: opened.vault,
        name: opened.vault,
        readOnly: opened.readOnly || opened.role === "viewer",
      },
      capabilities: {
        ...opened.capabilities,
        ...this.capabilities,
        textSearch: false,
        foreignFiles: false,
        ledger: false,
      },
      limits: opened.limits,
    };
    this.transport = new RemoteTransport(connection);
    this.link = new SidecarLink(this.transport, { epoch: connection.epoch });
    this.inner = new SidecarBackend(this.link, CONN, hello);
  }

  /** The vault id on the server. */
  get vault(): string {
    return this.connection.opened?.vault ?? "";
  }
  /** This device's role in the vault as of the last (re)open. */
  get role(): VaultRole | null {
    return this.connection.opened?.role ?? null;
  }
  /** The vault cannot be written from this device (viewer, or the server's vault is read-only). */
  get readOnly(): boolean {
    const o = this.connection.opened;
    return o === null || o.readOnly || o.role === "viewer";
  }

  private run<T>(call: () => Promise<T>): Promise<T> {
    if (this.closed)
      return Promise.reject(new RemoteStorageError("unavailable", "storage is closed", "closed"));
    const c = this.connection;
    if (c.state !== "open") {
      const reason = c.ended ?? "offline";
      return Promise.reject(
        new RemoteStorageError("unavailable", "the server cannot be reached", reason),
      );
    }
    return call().catch((e: unknown) => {
      // Closed while the call was in flight (vault switch, disconnect): the request may already have been sent and
      // applied, so the caller must read back instead of assuming it failed.
      if (this.closed && e instanceof SidecarStorageError && e.wireCode === "unavailable")
        throw new SidecarStorageError(
          "unavailable",
          "the connection was closed before the server answered",
          "unavailable",
          "outcome-unknown",
        );
      throw remap(e);
    });
  }

  // ---- notes ----
  list(options?: ListOptions): Promise<NoteSummary[]> {
    return this.run(() => this.inner.list(options));
  }
  read(id: string): Promise<NoteRecord> {
    return this.run(() => this.inner.read(id));
  }
  readMany(ids: readonly string[]): Promise<(NoteRecord | null)[]> {
    return this.run(() => this.inner.readMany(ids));
  }
  create(text: string, options?: CreateOptions): Promise<NoteSummary> {
    return this.run(() => this.inner.create(text, options));
  }
  createMany(
    items: readonly CreateManyItem[],
    options?: CreateManyOptions,
  ): Promise<CreateManyResult[]> {
    const onChunk = options?.onChunk;
    if (!onChunk) return this.run(() => this.inner.createMany(items, options));
    // The server sends no progress frames: report the whole job once it is done (unless a frame already did).
    let last = -1;
    return this.run(async () => {
      const results = await this.inner.createMany(items, {
        ...options,
        onChunk: (handled, total) => {
          last = handled;
          onChunk(handled, total);
        },
      });
      if (last !== items.length) onChunk(items.length, items.length);
      return results;
    });
  }
  write(id: string, text: string, options: WriteOptions): Promise<NoteSummary> {
    return this.run(() => this.inner.write(id, text, options));
  }
  move(id: string, group: GroupPath, options?: MutationOptions): Promise<NoteSummary> {
    return this.run(() => this.inner.move(id, group, options));
  }
  trash(id: string, options?: MutationOptions): Promise<NoteSummary> {
    return this.run(() => this.inner.trash(id, options));
  }
  restore(id: string, options?: MutationOptions): Promise<NoteSummary> {
    return this.run(() => this.inner.restore(id, options));
  }
  purge(id: string, options?: MutationOptions): Promise<void> {
    return this.run(() => this.inner.purge(id, options));
  }

  // ---- groups ----
  listGroups(): Promise<GroupPath[]> {
    return this.run(() => this.inner.listGroups());
  }
  createGroup(path: GroupPath): Promise<void> {
    return this.run(() => this.inner.createGroup(path));
  }
  renameGroup(from: GroupPath, to: GroupPath): Promise<void> {
    return this.run(() => this.inner.renameGroup(from, to));
  }
  deleteGroup(path: GroupPath): Promise<void> {
    return this.run(() => this.inner.deleteGroup(path));
  }
  trashGroup(path: GroupPath): Promise<GroupTrashResult> {
    return this.run(() => this.inner.trashGroup(path));
  }

  // ---- attachments ----
  putBlob(
    noteId: string,
    name: string,
    data: Uint8Array,
    options?: PutBlobOptions,
  ): Promise<BlobInfo> {
    return this.run(() => this.inner.putBlob(noteId, name, data, options));
  }
  getBlob(noteId: string, name: string): Promise<Uint8Array> {
    return this.run(() => this.inner.getBlob(noteId, name));
  }
  listBlobs(noteId: string, options?: ListBlobsOptions): Promise<BlobInfo[]> {
    return this.run(() => this.inner.listBlobs(noteId, options));
  }
  trashBlob(noteId: string, name: string): Promise<BlobInfo> {
    return this.run(() => this.inner.trashBlob(noteId, name));
  }
  restoreBlob(noteId: string, name: string): Promise<BlobInfo> {
    return this.run(() => this.inner.restoreBlob(noteId, name));
  }

  // ---- vault files ----
  readVaultFile(name: VaultFileName): Promise<VaultFileRecord> {
    return this.run(() => this.inner.readVaultFile(name));
  }
  writeVaultFile(
    name: VaultFileName,
    text: string,
    options: VaultFileWriteOptions,
  ): Promise<VaultFileRecord> {
    return this.run(() => this.inner.writeVaultFile(name, text, options));
  }
  listVaultFiles(dir: VaultFileDir): Promise<VaultFileRecord[]> {
    return this.run(() => this.inner.listVaultFiles(dir));
  }
  trashVaultFile(
    name: VaultFileName,
    options: { readonly expectedRev: string },
  ): Promise<VaultFileRecord> {
    return this.run(() => this.inner.trashVaultFile(name, options));
  }

  // ---- revisions ----
  listRevisions(noteId: string): Promise<RevisionHistory> {
    return this.run(() => this.inner.listRevisions(noteId));
  }
  readRevision(noteId: string, revisionId: string): Promise<RevisionRecord> {
    return this.run(() => this.inner.readRevision(noteId, revisionId));
  }
  saveRevision(noteId: string, options?: SaveRevisionOptions): Promise<SaveRevisionResult> {
    return this.run(() => this.inner.saveRevision(noteId, options));
  }
  restoreRevision(
    noteId: string,
    revisionId: string,
    options: RestoreRevisionOptions,
  ): Promise<RestoreRevisionResult> {
    return this.run(() => this.inner.restoreRevision(noteId, revisionId, options));
  }

  // ---- events and lifecycle ----
  watch(listener: StorageListener): Unsubscribe {
    return this.inner.watch(listener);
  }

  async close(): Promise<void> {
    if (this.closed) return;
    this.closed = true;
    await this.inner.close();
    this.link.dispose();
    this.transport.dispose();
    this.connection.close();
  }
}

export interface RemoteVaultTarget {
  /** The server key pinned when this device redeemed its invite. */
  serverPublic: Uint8Array;
  /** The vault id on the server. */
  vault: string;
}

/**
 * Connects to the server as a member, opens the vault and returns its backend. Rejects with `RemoteServerError` when
 * the first attempt fails (`unreachable`, `unknown-device`, `denied`, ...); after that, lost links and sessions are
 * replaced on their own while the backend is open.
 */
export async function openRemoteBackend(
  deps: RemoteDeps,
  device: RemoteDevice,
  target: RemoteVaultTarget,
): Promise<RemoteBackend> {
  if (deps.fetchInfo) {
    let info: ServerInfo | null = null;
    try {
      info = await deps.fetchInfo();
    } catch {
      // Unreachable or not answering: the connection attempt below reports that.
    }
    if (info && !sameKey(info.publicKey, target.serverPublic))
      throw new RemoteServerError("wrong-server", "the server's key is not the pinned one");
  }
  const connection = new ServerConnection(deps, device, target.serverPublic);
  await connection.start(target.vault);
  const opened = connection.opened;
  if (!opened) {
    connection.close();
    throw new RemoteServerError("incompatible", "the server did not open the vault");
  }
  return new RemoteBackend(connection, opened);
}
