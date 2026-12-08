// A property-test rig: two endpoints joined by a ChaosNet, a reconnect policy and a loop that moves
// virtual time. It knows nothing about sessions beyond `attach(link)`, so a transfer property can reuse it
// with its own endpoints (see `chaosSessions` for the session case).

import { type Link, PeerSession, isInitiator, pairedHandshakes } from "../src";
import { ChaosNet, type ChaosLinkPair, type ChaosProfile, Rng, VirtualClock } from "./chaos-link";
import { crypto } from "./session-helpers";

export interface ChaosEndpoint {
  attach(link: Link): void;
  /** Reconnecting stops once an endpoint reports "closed". */
  readonly state?: string;
}

/** Wait after a link ended before the next link is tried. */
export const RECONNECT_DELAY_MS = 200;

export class ChaosRig {
  readonly clock: VirtualClock;
  readonly net: ChaosNet;
  /** The newest link pair, live or not. */
  pair: ChaosLinkPair | null = null;
  private retryAt = 0;
  private stopped = false;

  constructor(
    readonly seed: number,
    profile: ChaosProfile,
    readonly a: ChaosEndpoint,
    readonly b: ChaosEndpoint,
    clock: VirtualClock,
  ) {
    this.clock = clock;
    this.net = new ChaosNet({ seed, profile, clock });
  }

  /** Virtual milliseconds since the rig started. */
  get elapsed(): number {
    return this.net.now();
  }

  get live(): boolean {
    return this.pair !== null && !this.pair.closed;
  }

  /** Stops attaching new links. */
  stop(): void {
    this.stopped = true;
  }

  /** Attaches a fresh link when none is live, the network is up and the retry delay passed. */
  maintain(): void {
    if (this.stopped || this.live) return;
    if (this.a.state === "closed" || this.b.state === "closed") return;
    if (!this.net.isUp() || this.clock.now() < this.retryAt) return;
    const pair = this.net.connect();
    this.pair = pair;
    pair.onClosed(() => {
      this.retryAt = this.clock.now() + RECONNECT_DELAY_MS;
    });
    this.a.attach(pair.a);
    this.b.attach(pair.b);
  }

  private nextEvent(): number | null {
    const times: number[] = [];
    const t = this.clock.nextAt();
    if (t !== null) times.push(t);
    if (!this.stopped && !this.live && this.a.state !== "closed" && this.b.state !== "closed") {
      const up = this.net.nextUpAt();
      if (up !== null) times.push(Math.max(up, this.retryAt));
    }
    return times.length ? Math.min(...times) : null;
  }

  /**
   * Moves virtual time until `done()` holds (true) or `maxMs` of virtual time passed (false). Promise
   * callbacks are given a chance to run after every step, so `done` may depend on them.
   */
  async runUntil(done: () => boolean, maxMs: number): Promise<boolean> {
    const limit = this.clock.now() + maxMs;
    for (let steps = 0; steps < 2_000_000; steps++) {
      this.maintain();
      await settleMicrotasks();
      if (done()) return true;
      const next = this.nextEvent();
      if (next === null || next > limit) {
        this.clock.advanceTo(limit);
        await settleMicrotasks();
        return done();
      }
      this.clock.advanceTo(Math.max(next, this.clock.now()));
    }
    throw new Error(`chaos rig did not finish (seed ${this.seed})`);
  }
}

async function settleMicrotasks(): Promise<void> {
  for (let i = 0; i < 4; i++) await Promise.resolve();
}

export interface ChaosSessions {
  rig: ChaosRig;
  a: PeerSession;
  b: PeerSession;
}

/** Two paired sessions over a chaos network; the session id and the workload rng derive from the seed. */
export function chaosSessions(
  seed: number,
  profile: ChaosProfile,
  keys?: { ka: Uint8Array; kb: Uint8Array },
): ChaosSessions {
  const c = crypto();
  const clock = new VirtualClock();
  const ka = keys?.ka ?? c.generatePrivateKey();
  const kb = keys?.kb ?? c.generatePrivateKey();
  const pa = c.publicKey(ka);
  const pb = c.publicKey(kb);
  const aInit = isInitiator(pa, pb);
  const r = new Rng(seed).fork(0x53494431);
  /** Each device has its own session id (a changed id means a restart). */
  const freshSid = (): Uint8Array => {
    const sid = new Uint8Array(16);
    new DataView(sid.buffer).setBigUint64(0, r.nextU64());
    new DataView(sid.buffer).setBigUint64(8, r.nextU64());
    return sid;
  };
  const make = (mine: Uint8Array, theirs: Uint8Array, initiator: boolean) =>
    new PeerSession({
      initiator,
      handshake: pairedHandshakes(c, mine, theirs),
      crypto: c,
      clock,
      sessionId: freshSid(),
    });
  const a = make(ka, pb, aInit);
  const b = make(kb, pa, !aInit);
  return { rig: new ChaosRig(seed, profile, a, b, clock), a, b };
}
