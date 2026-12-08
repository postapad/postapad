// L0 links over a relay room's signal messages (kind "relay-signal", docs/SESSION.md section 1). A session between
// paired devices starts here: its Noise KK handshake and the WebRTC negotiation (inside encrypted frames) travel as
// relay signals, then the session moves to a direct or forwarded link.
//
// Every frame is tagged with a link generation: `0x53 · generation (4 bytes, big-endian) · link frame`. The Noise
// initiator picks a new random generation for every link it opens; the responder makes a link for each new generation
// it sees and retires the previous one. A retired generation is never delivered again, so frames of an old link never
// reach a new one (the link contract), whatever order the two devices replace links in.
//
// Relay signals carry control traffic only: frames over SIGNAL_LINK_FRAME_MAX bytes are dropped (a link may lose
// frames). Bulk data (transfer chunks) waits for a direct or forwarded link, so a relay that does not offer its
// forwarder never carries a bundle through its signal path.
import { LINK_FRAME_MAX, type Link, type Off } from "@postapad/protocol";

/** Largest link frame sent over relay signals; larger frames are dropped. */
export const SIGNAL_LINK_FRAME_MAX = 8192;
const TAG = 0x53;
const HEADER = 5;
/** Retired generations remembered per peer. */
const RETIRED_MAX = 64;

/** One relay peer in a room, as a signal pipe. */
export interface SignalPipe {
  send(bytes: Uint8Array): void;
  onMessage(listener: (bytes: Uint8Array) => void): Off;
}

export type SignalRole = "initiator" | "responder";

export interface SignalLinksOptions {
  pipe: SignalPipe;
  role: SignalRole;
  /** Responder: a new link arrived from the peer; attach it to the session before this returns. */
  onIncoming?(link: Link): void;
  /** A random 32-bit generation (tests make it deterministic). */
  randomGeneration?: () => number;
  /** Generations retired earlier for this peer (kept across sessions with the same peer). */
  retired?: Set<number>;
}

export function encodeSignalFrame(generation: number, frame: Uint8Array): Uint8Array {
  const out = new Uint8Array(HEADER + frame.length);
  out[0] = TAG;
  new DataView(out.buffer).setUint32(1, generation >>> 0, false);
  out.set(frame, HEADER);
  return out;
}

export function decodeSignalFrame(
  bytes: Uint8Array,
): { generation: number; frame: Uint8Array } | null {
  if (bytes.length <= HEADER || bytes[0] !== TAG) return null;
  const generation = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength).getUint32(
    1,
    false,
  );
  if (generation === 0) return null;
  return { generation, frame: bytes.subarray(HEADER) };
}

function defaultGeneration(): number {
  const v = new Uint32Array(1);
  for (;;) {
    globalThis.crypto.getRandomValues(v);
    if (v[0]! !== 0) return v[0]!;
  }
}

class SignalLink implements Link {
  readonly kind = "relay-signal" as const;
  private readonly bytesListeners = new Set<(b: Uint8Array) => void>();
  private readonly closeListeners = new Set<(r: string) => void>();
  closed = false;

  constructor(
    readonly generation: number,
    private readonly pipe: SignalPipe,
    private readonly onClosed: (link: SignalLink) => void,
  ) {}

  send(bytes: Uint8Array): void {
    if (bytes.length > LINK_FRAME_MAX) throw new RangeError("link frame over 16384 bytes");
    if (this.closed || bytes.length === 0 || bytes.length > SIGNAL_LINK_FRAME_MAX) return;
    this.pipe.send(encodeSignalFrame(this.generation, bytes));
  }

  onBytes(listener: (bytes: Uint8Array) => void): Off {
    this.bytesListeners.add(listener);
    return () => this.bytesListeners.delete(listener);
  }

  onClose(listener: (reason: string) => void): Off {
    this.closeListeners.add(listener);
    return () => this.closeListeners.delete(listener);
  }

  close(): void {
    this.end("closed");
  }

  deliver(frame: Uint8Array): void {
    if (this.closed) return;
    for (const l of [...this.bytesListeners]) l(frame.slice());
  }

  end(reason: string): void {
    if (this.closed) return;
    this.closed = true;
    this.onClosed(this);
    for (const l of [...this.closeListeners]) l(reason);
  }
}

/** The relay-signal links to one peer. */
export class SignalLinks {
  private current: SignalLink | null = null;
  private readonly retired: Set<number>;
  private readonly off: Off;
  private stopped = false;

  constructor(private readonly o: SignalLinksOptions) {
    this.retired = o.retired ?? new Set<number>();
    this.off = o.pipe.onMessage((bytes) => {
      this.receive(bytes);
    });
  }

  /** Initiator: a new link with a fresh generation (the previous one is retired). */
  open(): Link {
    if (this.o.role !== "initiator") throw new Error("only the initiator opens signal links");
    if (this.stopped) throw new Error("signal links stopped");
    const random = this.o.randomGeneration ?? defaultGeneration;
    let generation = random();
    while (generation === 0 || this.retired.has(generation)) generation = random();
    return this.replace(generation);
  }

  /** Closes the current link and stops listening. */
  stop(): void {
    if (this.stopped) return;
    this.stopped = true;
    this.off();
    this.current?.end("stopped");
  }

  private replace(generation: number): SignalLink {
    this.current?.end("replaced");
    const link = new SignalLink(generation, this.o.pipe, (l) => {
      this.retire(l.generation);
      if (this.current === l) this.current = null;
    });
    this.current = link;
    return link;
  }

  private retire(generation: number): void {
    this.retired.add(generation);
    if (this.retired.size > RETIRED_MAX) {
      const oldest = this.retired.values().next().value;
      if (oldest !== undefined) this.retired.delete(oldest);
    }
  }

  private receive(bytes: Uint8Array): void {
    if (this.stopped) return;
    const f = decodeSignalFrame(bytes);
    if (!f || this.retired.has(f.generation)) return;
    if (this.current?.generation === f.generation) {
      this.current.deliver(f.frame);
      return;
    }
    // Only the responder follows the peer to a new generation; the initiator's own link decides for it.
    if (this.o.role !== "responder") return;
    const link = this.replace(f.generation);
    this.o.onIncoming?.(link);
    link.deliver(f.frame);
  }
}

const NUDGE = 0x4e;
const NUDGE_LEN = 9;

/**
 * "I have something for you": the Noise responder sends this (8 random bytes, nothing else) so that the initiator
 * opens a session. The relay already knows both devices are in the room; the nudge tells it nothing more.
 */
export function encodeNudge(nonce: Uint8Array): Uint8Array {
  if (nonce.length !== NUDGE_LEN - 1) throw new RangeError("nudge nonce is 8 bytes");
  const out = new Uint8Array(NUDGE_LEN);
  out[0] = NUDGE;
  out.set(nonce, 1);
  return out;
}

/** The nonce of a nudge as hex, or null when `bytes` is not one. */
export function decodeNudge(bytes: Uint8Array): string | null {
  if (bytes.length !== NUDGE_LEN || bytes[0] !== NUDGE) return null;
  return Array.from(bytes.subarray(1), (b) => b.toString(16).padStart(2, "0")).join("");
}
