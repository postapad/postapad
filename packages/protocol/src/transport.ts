// Transport layers shared by sharing (relay, WebRTC) and later sync. Interfaces only; see the
// "Transport layers" section of docs/PROTOCOL.md.
//
//   L3 channels  named, per-channel ordered and acknowledged messages ("transfer", ...)
//   L2 resume    session id, outbox with ack and retransmit, message-id dedup, link switching
//   L1 secure    end-to-end encrypted frames (handshake and AEAD come from the crypto package)
//   L0 links     byte pipes: WebRTC data channel, relay forwarder, relay signals, in-memory (tests), direct WebSocket
//
// The L1-L3 implementation is in session/ (docs/SESSION.md).

/** Kinds of L0 links. */
export type LinkKind = "webrtc-dc" | "relay-forward" | "relay-signal" | "memory" | "ws-direct";

/** Unsubscribe function returned by every `on*` registration. */
export type Off = () => void;

/**
 * L0: an unreliable byte pipe that may close at any time. It carries frames of up to 16384 bytes
 * (`LINK_FRAME_MAX`) and never delivers bytes that were sent on another link object.
 */
export interface Link {
  readonly kind: LinkKind;
  /** Sends one frame; frames may be lost or the link may close. */
  send(bytes: Uint8Array): void;
  onBytes(listener: (bytes: Uint8Array) => void): Off;
  onClose(listener: (reason: string) => void): Off;
  close(): void;
}

/** L1: an authenticated, encrypted pipe over one link. */
export interface SecureSession {
  /** Protocol version agreed in the handshake (bound into the handshake prologue). */
  readonly protocolV: number;
  /** Fingerprint of the remote static key, for display and pair records. */
  readonly remoteFingerprint: string;
  send(plaintext: Uint8Array): void;
  onMessage(listener: (plaintext: Uint8Array) => void): Off;
  onClose(listener: (reason: string) => void): Off;
  close(): void;
}

export type SessionPath = "direct" | "relayed" | "lan";
export type SessionState = "connecting" | "open" | "reconnecting" | "closed";

/** L3: one named channel of a session. */
export interface Channel {
  readonly name: string;
  /** Resolves once the peer acknowledged the message; `id` makes a resend idempotent. */
  send(message: Uint8Array, options?: { id?: string }): Promise<void>;
  /** Each message id is delivered at most once per session. */
  onMessage(listener: (message: Uint8Array, id: string) => void): Off;
}

/** L2: a resumable session that survives link changes. */
export interface Session {
  readonly id: string;
  readonly state: SessionState;
  readonly path: SessionPath;
  channel(name: string): Channel;
  onState(listener: (state: SessionState) => void): Off;
  close(): void;
}
