// The home side of "remote access through the relay": carries the session messages of a paired device between its
// relayed device session (Noise with the pairing record, M6) and the desktop's embedded server, which runs in the
// storage engine. This page only moves bytes: the engine runs the same server session it runs for a direct link, with
// the device's key as its identity, so the member list and roles apply exactly as there (a key that is not a member
// can only redeem an invite). No second writer, no role check here.
//
// DOM-free: the engine's `peer` calls and the clock come in through `PeerHost`, the device session through
// `BridgedSession`, so the framing and the identity mapping are unit-tested without a shell.
import {
  decodeBase64,
  encodeBase64,
  keyToHex,
  type Channel,
  type Off,
  type SessionClock,
} from "@postapad/protocol";

/** The server's channels and the device-session channel each one travels on (a device session has its own `sync`). */
export const BRIDGE_CHANNELS = {
  rpc: "vault-rpc",
  sync: "vault-sync",
  awareness: "vault-awareness",
  policy: "vault-policy",
} as const;
export type ServerChannel = keyof typeof BRIDGE_CHANNELS;
export const SERVER_CHANNELS = Object.keys(BRIDGE_CHANNELS) as ServerChannel[];

/** What the desktop shell offers: one call per engine operation (`remoteAccess.peer`). */
export interface PeerHost {
  peer(
    call:
      | { op: "open"; peer: string }
      | { op: "send"; session: number; channel: ServerChannel; data: string }
      | { op: "poll"; session: number; waitMs?: number }
      | { op: "close"; session: number },
  ): Promise<{ ok: true; value: unknown } | { ok: false; code: string }>;
}

/** The parts of a device session the bridge uses. */
export interface BridgedSession {
  readonly session: {
    channel(name: string): Channel;
    /** The peer's Noise key, authenticated by the pairing handshake; null before the session opened. */
    readonly remoteStatic: Uint8Array | null;
  };
  onEnd(listener: () => void): Off;
  close(reason?: "closed"): void;
}

export const POLL_WAIT_MS = 1_000;
const POLL_RETRY_MS = 1_000;

/** One paired device's session with the engine. */
export class BridgedPeer {
  private engineSession: number | null = null;
  private opening = false;
  private queue: { channel: ServerChannel; bytes: Uint8Array }[] = [];
  private chain: Promise<void> = Promise.resolve();
  private stopped = false;
  private readonly channels = new Map<ServerChannel, Channel>();
  private readonly offs: Off[] = [];

  constructor(
    private readonly host: PeerHost,
    private readonly ds: BridgedSession,
    private readonly clock: SessionClock,
  ) {
    // Opened now, before the session starts, so nothing the device sends is dropped.
    for (const name of SERVER_CHANNELS) {
      const ch = ds.session.channel(BRIDGE_CHANNELS[name]);
      this.channels.set(name, ch);
      this.offs.push(
        ch.onMessage((bytes) => {
          this.inbound(name, bytes);
        }),
      );
    }
    this.offs.push(
      ds.onEnd(() => {
        this.stop();
      }),
    );
  }

  /** The engine's session id, once opened (tests). */
  get session(): number | null {
    return this.engineSession;
  }

  /** The device's key as the engine is told it: lower-case hex of the authenticated Noise key. */
  private peerKey(): string | null {
    const key = this.ds.session.remoteStatic;
    return key ? keyToHex(key) : null;
  }

  private inbound(channel: ServerChannel, bytes: Uint8Array): void {
    if (this.stopped) return;
    this.queue.push({ channel, bytes: bytes.slice() });
    if (this.engineSession !== null) {
      this.flush();
      return;
    }
    if (this.opening) return;
    const key = this.peerKey();
    if (key === null) {
      // Not authenticated: nothing is handed over.
      this.queue = [];
      return;
    }
    this.opening = true;
    void this.host.peer({ op: "open", peer: key }).then(
      (r) => {
        this.opening = false;
        if (this.stopped) {
          if (r.ok) this.closeEngine((r.value as { session?: number }).session);
          return;
        }
        const id = r.ok ? (r.value as { session?: unknown }).session : null;
        if (typeof id !== "number") {
          this.fail();
          return;
        }
        this.engineSession = id;
        this.flush();
        void this.pollLoop(id);
      },
      () => {
        this.opening = false;
        this.fail();
      },
    );
  }

  /** Hands queued messages to the engine in arrival order. */
  private flush(): void {
    const id = this.engineSession;
    if (id === null) return;
    const items = this.queue;
    this.queue = [];
    for (const m of items) {
      this.chain = this.chain.then(async () => {
        if (this.stopped) return;
        try {
          const r = await this.host.peer({
            op: "send",
            session: id,
            channel: m.channel,
            data: encodeBase64(m.bytes),
          });
          if (!r.ok) this.fail();
        } catch {
          this.fail();
        }
      });
    }
  }

  private async pollLoop(id: number): Promise<void> {
    while (!this.stopped) {
      let r;
      try {
        r = await this.host.peer({ op: "poll", session: id, waitMs: POLL_WAIT_MS });
      } catch {
        r = null;
      }
      if (this.isStopped()) return;
      if (!r?.ok) {
        if (r?.code === "not-found") {
          this.fail();
          return;
        }
        await new Promise<void>((resolve) => {
          this.clock.setTimer(resolve, POLL_RETRY_MS);
        });
        continue;
      }
      const v = r.value as { messages?: unknown; closed?: unknown };
      if (Array.isArray(v.messages)) {
        for (const m of v.messages as unknown[]) {
          const x = m as { channel?: unknown; data?: unknown } | null;
          if (typeof x?.channel !== "string" || typeof x.data !== "string") continue;
          const ch = this.channels.get(x.channel as ServerChannel);
          const bytes = decodeBase64(x.data);
          if (!ch || !bytes) continue;
          ch.send(bytes).catch(() => undefined);
        }
      }
      if (v.closed === true) {
        // The engine ended the session (the member was removed, a rejected invite): so does the device session.
        this.engineSession = null;
        this.fail();
        return;
      }
    }
  }

  private isStopped(): boolean {
    return this.stopped;
  }

  private closeEngine(id: number | undefined): void {
    if (typeof id === "number")
      void this.host.peer({ op: "close", session: id }).catch(() => undefined);
  }

  private fail(): void {
    if (this.stopped) return;
    this.stop();
    this.ds.close("closed");
  }

  /** Ends the engine's session and stops listening on the device session. */
  stop(): void {
    if (this.stopped) return;
    this.stopped = true;
    for (const off of this.offs) off();
    this.queue = [];
    this.closeEngine(this.engineSession ?? undefined);
    this.engineSession = null;
  }
}

/** Every bridged device while the bridge runs. */
export class RelayBridge {
  private readonly peers = new Map<BridgedSession, BridgedPeer>();

  constructor(
    private readonly host: PeerHost,
    private readonly clock: SessionClock,
  ) {}

  /** A device session was created (before it starts): bridge it. */
  attach(ds: BridgedSession): void {
    if (this.peers.has(ds)) return;
    const peer = new BridgedPeer(this.host, ds, this.clock);
    this.peers.set(ds, peer);
    ds.onEnd(() => {
      this.peers.delete(ds);
    });
  }

  get size(): number {
    return this.peers.size;
  }

  /** The bridge was switched off (or remote access stopped): every device is let go. */
  stopAll(): void {
    for (const [ds, peer] of [...this.peers]) {
      peer.stop();
      ds.close("closed");
    }
    this.peers.clear();
  }
}
