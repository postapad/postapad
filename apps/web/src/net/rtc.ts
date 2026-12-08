// L0 link over a WebRTC data channel (docs/SESSION.md section 1). This is the only module that creates a
// RTCPeerConnection (lint bans it elsewhere), like WebSocket in net/relay.
//
// - ICE servers come only from the configured relay's `welcome.ice`: there is no built-in STUN or TURN host.
// - The offer, answer and ICE candidates travel through the injected `signaling` pipe, which the caller backs with an
//   encrypted session channel, so the relay never sees an address or fingerprint. They are never logged here.
// - The channel is unordered with no retransmits: the link contract is an unreliable pipe, and the session layer
//   above resends. Frames are at most LINK_FRAME_MAX bytes.
import { LINK_FRAME_MAX, type IceServer, type Link, type Off } from "@postapad/protocol";

/** A pipe for the negotiation messages; the caller makes it reliable and private (an encrypted session channel). */
export interface RtcSignaling {
  send(message: Uint8Array): void;
  onMessage(listener: (message: Uint8Array) => void): Off;
}

export interface RtcTimers {
  set(fn: () => void, ms: number): unknown;
  clear(handle: unknown): void;
}

export interface RtcLinkOptions {
  /** `welcome.ice` of the relay in use. Empty: only host candidates (same network). */
  iceServers: readonly IceServer[];
  /** One side starts the negotiation: the session's initiator. */
  initiator: boolean;
  signaling: RtcSignaling;
  /** Give up when the channel is not open after this long. Default 15 s. */
  timeoutMs?: number;
  /** Replaces `new RTCPeerConnection` (tests). */
  createPeer?: (config: RTCConfiguration) => RTCPeerConnection;
  timers?: RtcTimers;
}

export type RtcFailure = "timeout" | "failed" | "closed" | "unsupported";

export class RtcLinkError extends Error {
  constructor(readonly reason: RtcFailure) {
    super(`webrtc link: ${reason}`);
    this.name = "RtcLinkError";
  }
}

export const RTC_TIMEOUT_MS = 15_000;
/** Frames are dropped (not queued) while this much is waiting in the channel: the link may lose frames. */
export const RTC_BUFFER_MAX = 1 << 20;
/** Largest negotiation message; it must fit one session channel message (16,256 bytes). */
export const RTC_SIGNAL_MAX = 16_000;
const LABEL = "postapad";

/** `RTCConfiguration.iceServers` from the relay's list; never adds a server of its own. */
export function toRtcIceServers(ice: readonly IceServer[]): RTCIceServer[] {
  return ice.map((s) => {
    const out: RTCIceServer = { urls: [...s.urls] };
    if (s.username !== undefined) out.username = s.username;
    if (s.credential !== undefined) out.credential = s.credential;
    return out;
  });
}

type SignalMsg =
  { t: "offer" | "answer"; sdp: string } | { t: "ice"; c: RTCIceCandidateInit } | { t: "ice-end" };

const enc = new TextEncoder();
const dec = new TextDecoder("utf-8", { fatal: true });

function encodeSignal(m: SignalMsg): Uint8Array {
  const bytes = enc.encode(JSON.stringify(m));
  if (bytes.length > RTC_SIGNAL_MAX) throw new RtcLinkError("failed");
  return bytes;
}

function str(v: unknown): string | undefined {
  return typeof v === "string" ? v : undefined;
}

/** Strict parse of a negotiation message; anything else is dropped by the caller. */
export function decodeSignal(bytes: Uint8Array): SignalMsg | null {
  if (bytes.length === 0 || bytes.length > RTC_SIGNAL_MAX) return null;
  let v: unknown;
  try {
    v = JSON.parse(dec.decode(bytes));
  } catch {
    return null;
  }
  if (typeof v !== "object" || v === null) return null;
  const o = v as Record<string, unknown>;
  const t = o.t;
  if (t === "offer" || t === "answer") {
    const sdp = str(o.sdp);
    return sdp === undefined || sdp.length === 0 ? null : { t, sdp };
  }
  if (t === "ice-end") return { t };
  if (t === "ice") {
    const c = o.c;
    if (typeof c !== "object" || c === null) return null;
    const r = c as Record<string, unknown>;
    const candidate = str(r.candidate);
    if (candidate === undefined) return null;
    const init: RTCIceCandidateInit = { candidate };
    if (typeof r.sdpMid === "string") init.sdpMid = r.sdpMid;
    if (typeof r.sdpMLineIndex === "number") init.sdpMLineIndex = r.sdpMLineIndex;
    if (typeof r.usernameFragment === "string") init.usernameFragment = r.usernameFragment;
    return { t, c: init };
  }
  return null;
}

/**
 * Negotiates a data channel with the peer and resolves with the open link. Rejects with `RtcLinkError`
 * (`timeout`, `failed`, `closed`, `unsupported`); the caller then falls back to another link. Candidate addresses
 * are never written to the console or into errors.
 */
export function openRtcLink(o: RtcLinkOptions): Promise<Link> {
  const timers: RtcTimers = o.timers ?? {
    set: (fn, ms) => setTimeout(fn, ms),
    clear: (h) => clearTimeout(h as ReturnType<typeof setTimeout>),
  };
  const config: RTCConfiguration = { iceServers: toRtcIceServers(o.iceServers) };
  let pc: RTCPeerConnection;
  try {
    pc = o.createPeer
      ? o.createPeer(config)
      : (() => {
          if (typeof RTCPeerConnection === "undefined") throw new RtcLinkError("unsupported");
          return new RTCPeerConnection(config);
        })();
  } catch (e) {
    return Promise.reject(e instanceof RtcLinkError ? e : new RtcLinkError("unsupported"));
  }

  return new Promise<Link>((resolve, reject) => {
    let settled = false;
    let closed = false;
    let dc: RTCDataChannel | null = null;
    let remoteSet = false;
    const early: RTCIceCandidateInit[] = [];
    const bytesListeners = new Set<(b: Uint8Array) => void>();
    const closeListeners = new Set<(r: string) => void>();
    let offSignal: Off = () => undefined;
    let timer: unknown = null;

    const teardown = (): void => {
      offSignal();
      if (timer !== null) timers.clear(timer);
      timer = null;
      pc.onicecandidate = null;
      pc.ondatachannel = null;
      pc.onconnectionstatechange = null;
      if (dc) {
        dc.onopen = null;
        dc.onclose = null;
        dc.onerror = null;
        dc.onmessage = null;
        try {
          dc.close();
        } catch {
          /* already closed */
        }
      }
      try {
        pc.close();
      } catch {
        /* already closed */
      }
    };

    const fail = (reason: RtcFailure): void => {
      if (closed) return;
      closed = true;
      teardown();
      if (!settled) {
        settled = true;
        reject(new RtcLinkError(reason));
      } else {
        for (const l of [...closeListeners]) l(reason);
      }
    };

    const link: Link = {
      kind: "webrtc-dc",
      send(bytes) {
        if (bytes.length > LINK_FRAME_MAX) throw new RangeError("link frame over 16384 bytes");
        if (closed || dc?.readyState !== "open" || bytes.length === 0) return;
        if (dc.bufferedAmount > RTC_BUFFER_MAX) return; // lossy by contract
        dc.send(bytes.slice());
      },
      onBytes(l) {
        bytesListeners.add(l);
        return () => bytesListeners.delete(l);
      },
      onClose(l) {
        closeListeners.add(l);
        return () => closeListeners.delete(l);
      },
      close() {
        fail("closed");
      },
    };

    const adopt = (channel: RTCDataChannel): void => {
      if (dc || closed) {
        channel.close();
        return;
      }
      dc = channel;
      channel.binaryType = "arraybuffer";
      channel.onmessage = (ev: MessageEvent) => {
        const d: unknown = ev.data;
        const bytes =
          d instanceof ArrayBuffer ? new Uint8Array(d) : ArrayBuffer.isView(d) ? asBytes(d) : null;
        if (!bytes?.length || bytes.length > LINK_FRAME_MAX) return;
        for (const l of [...bytesListeners]) l(bytes);
      };
      channel.onclose = () => {
        fail("closed");
      };
      channel.onerror = () => undefined; // `close` follows
      const opened = (): void => {
        if (settled || closed) return;
        settled = true;
        if (timer !== null) timers.clear(timer);
        timer = null;
        resolve(link);
      };
      channel.onopen = opened;
      if (channel.readyState === "open") opened();
    };

    pc.onicecandidate = (ev) => {
      try {
        if (ev.candidate) {
          const c = ev.candidate.toJSON();
          o.signaling.send(encodeSignal({ t: "ice", c }));
        } else {
          o.signaling.send(encodeSignal({ t: "ice-end" }));
        }
      } catch {
        /* the signalling pipe is gone; the timeout ends this */
      }
    };
    pc.onconnectionstatechange = () => {
      if (pc.connectionState === "failed" || pc.connectionState === "closed") fail("failed");
    };
    pc.ondatachannel = (ev) => {
      if (!o.initiator && ev.channel.label === LABEL) adopt(ev.channel);
    };

    const flushEarly = async (): Promise<void> => {
      remoteSet = true;
      for (const c of early.splice(0)) await pc.addIceCandidate(c).catch(() => undefined);
    };

    offSignal = o.signaling.onMessage((raw) => {
      const m = decodeSignal(raw);
      if (!m || closed) return;
      void (async () => {
        try {
          if (m.t === "offer" && !o.initiator && !remoteSet) {
            await pc.setRemoteDescription({ type: "offer", sdp: m.sdp });
            await flushEarly();
            const answer = await pc.createAnswer();
            await pc.setLocalDescription(answer);
            o.signaling.send(encodeSignal({ t: "answer", sdp: answer.sdp ?? "" }));
          } else if (m.t === "answer" && o.initiator && !remoteSet) {
            await pc.setRemoteDescription({ type: "answer", sdp: m.sdp });
            await flushEarly();
          } else if (m.t === "ice") {
            if (remoteSet) await pc.addIceCandidate(m.c).catch(() => undefined);
            else if (early.length < 64) early.push(m.c);
          }
        } catch {
          fail("failed");
        }
      })();
    });

    timer = timers.set(() => {
      timer = null;
      if (!settled) fail("timeout");
    }, o.timeoutMs ?? RTC_TIMEOUT_MS);

    if (o.initiator) {
      void (async () => {
        try {
          adopt(pc.createDataChannel(LABEL, { ordered: false, maxRetransmits: 0 }));
          const offer = await pc.createOffer();
          await pc.setLocalDescription(offer);
          o.signaling.send(encodeSignal({ t: "offer", sdp: offer.sdp ?? "" }));
        } catch {
          fail("failed");
        }
      })();
    }
  });
}

function asBytes(v: ArrayBufferView): Uint8Array {
  return new Uint8Array(v.buffer.slice(v.byteOffset, v.byteOffset + v.byteLength) as ArrayBuffer);
}
