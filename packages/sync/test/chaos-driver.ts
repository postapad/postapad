// The seeded convergence run: N clients (2 to 5) edit one note through the TypeScript hub over `ChaosLink`s while
// the network drops, duplicates, reorders, delays, cuts and partitions, roles change, the session goes exclusive
// and editors are taken over. Everything runs on a virtual clock and one seed fixes the whole run, including the
// schedule of those events, so a failing seed replays exactly. The run ends when every replica equals the hub.
import * as Y from "yjs";
import { NoteHub, decodePolicyMessage, materialize, type HubOutput, type Role } from "../src/index";
import {
  ChaosNet,
  PROFILES,
  Rng,
  VirtualClock,
  type ChaosLinkPair,
  type ChaosProfile,
  type ChaosStats,
} from "../../protocol/test/chaos-link";
import { SyncClient, TAG, mux, policyBytes } from "./chaos-client";

const NOTE_ID = "01JF0000000000000000000001";
const INFO = { noteId: NOTE_ID, lineage: "01JF00000000000000000000A1", epoch: 1 };
const FILE = `---\nid: ${NOTE_ID}\ntitle: T\n---\nstart\n`;

/** Virtual time of one loop step. */
const STEP_MS = 50;
const RESYNC_MS = 1_000;
const RECONNECT_MS = 200;

export const FIXED_SEED_COUNT = 200;

/** The seeds to run: `POSTAPAD_CHAOS_SEED` replays one, `POSTAPAD_CHAOS_SEEDS` runs that many (default 200). */
export function chaosSeeds(env: Record<string, string | undefined> = process.env): number[] {
  const one = env.POSTAPAD_CHAOS_SEED;
  if (one !== undefined && one !== "") return [Number(one)];
  const n = Number(env.POSTAPAD_CHAOS_SEEDS || FIXED_SEED_COUNT);
  return Array.from({ length: n }, (_, i) => i + 1);
}

export const replayCommand = (seed: number): string =>
  `POSTAPAD_CHAOS_SEED=${seed} node scripts/vitest.mjs run packages/sync/test/chaos.test.ts`;

export interface RunOptions {
  /** Active (typing) phase in virtual milliseconds. */
  activeMs?: number;
  /** Fixed client count; by default 2 to 5 chosen by the seed. */
  clients?: number;
}

export interface RunResult {
  seed: number;
  clients: number;
  profile: string;
  ok: boolean;
  /** Why the run failed. */
  reason?: string;
  hubText: string;
  stats: ChaosStats;
  edits: number;
  rebuilds: number;
  /** Virtual milliseconds until the replicas matched. */
  settledAtMs: number;
}

const PROFILE_NAMES = ["lossy", "flaky", "hostile", "standard"] as const;

function profileFor(name: (typeof PROFILE_NAMES)[number], cutsUntilMs: number): ChaosProfile {
  const base: ChaosProfile = PROFILES[name];
  return {
    ...base,
    horizonMs: cutsUntilMs,
    outage: name === "standard" ? [6_000, 5_000] : base.outage,
  };
}

const eq = (a: Uint8Array, b: Uint8Array): boolean =>
  a.length === b.length && a.every((x, i) => x === b[i]);

interface Conn {
  index: number;
  peer: number;
  role: Role;
  client: SyncClient;
  net: ChaosNet;
  pair: ChaosLinkPair | null;
  retryAt: number;
}

export function runChaos(seed: number, options: RunOptions = {}): RunResult {
  const rng = new Rng(seed).fork(0x43484f53);
  const activeMs = options.activeMs ?? 14_000;
  const count = options.clients ?? 2 + rng.range(0, 3);
  const profileName = PROFILE_NAMES[rng.range(0, PROFILE_NAMES.length - 1)]!;
  const profile = profileFor(profileName, activeMs + 4_000);
  const clock = new VirtualClock(0);
  const hub = NoteHub.open(FILE, INFO, { host: { deviceId: "host", name: "Host" }, clientId: 1 });
  let nextClientId = 10_000;
  const answers = rng.fork(1);
  const typing = rng.fork(2);

  const conns: Conn[] = [];
  const connOf = (peer: number): Conn | undefined => conns.find((c) => c.peer === peer);

  const sendTo = (peer: number, tag: number, payload: Uint8Array): void => {
    const c = connOf(peer);
    if (c?.pair && !c.pair.closed) c.pair.b.send(mux(tag, payload));
  };

  const dispatch = (out: HubOutput | null): void => {
    if (out === null) return;
    for (const o of out.send) {
      if (o.channel === "awareness") continue;
      const subs = hub.subscribers();
      const to =
        o.to === "all"
          ? subs
          : "peer" in o.to
            ? [o.to.peer]
            : subs.filter((p) => p !== (o.to as { except: number }).except);
      for (const p of to) {
        if (o.channel === "sync") sendTo(p, TAG.sync, o.frame);
        else sendTo(p, TAG.policy, policyBytes(o.message).subarray(1));
      }
    }
    // The runtime writes the file as soon as it can.
    const w = hub.takeWrite();
    if (w) hub.written(w);
  };

  let active = true;
  for (let i = 0; i < count; i++) {
    const net = new ChaosNet({ seed: seed * 16 + i + 1, profile, clock });
    const conn: Conn = {
      index: i,
      peer: i + 2,
      role: i === 0 ? "owner" : "editor",
      net,
      pair: null,
      retryAt: 0,
      client: new SyncClient({
        noteId: NOTE_ID,
        nextClientId: () => nextClientId++,
        onAsk: (requestId) => {
          const wait = answers.range(100, 800);
          const accept = answers.chance(0.7);
          clock.setTimer(() => conn.client.answerTakeover(requestId, accept), wait);
        },
      }),
    };
    conns.push(conn);
    // Typing and anti-entropy chains, on the virtual clock.
    const typeLater = (): void => {
      clock.setTimer(
        () => {
          if (!active) return;
          // A few clients type although the hub told them not to: the hub must refuse, the client start over.
          conn.client.edit(typing, typing.chance(0.03));
          typeLater();
        },
        typing.range(100, 500),
      );
    };
    typeLater();
    const resyncLater = (): void => {
      clock.setTimer(() => {
        conn.client.resync();
        resyncLater();
      }, RESYNC_MS);
    };
    resyncLater();
  }

  const maintain = (): void => {
    for (const c of conns) {
      if (c.pair && !c.pair.closed) continue;
      if (!c.net.isUp() || clock.now() < c.retryAt) continue;
      const pair = c.net.connect();
      c.pair = pair;
      const identity = { deviceId: `device-${c.peer}`, name: `Guest ${c.peer}` };
      hub.connect(c.peer, identity, c.role);
      pair.b.onBytes((raw) => {
        if (c.pair !== pair || raw.length < 1) return;
        const payload = raw.subarray(1);
        if (raw[0] === TAG.sync) dispatch(hub.handleFrame(c.peer, payload));
        else if (raw[0] === TAG.policy) {
          const m = decodePolicyMessage(new TextDecoder().decode(payload));
          if (m !== null) dispatch(hub.handlePolicy(c.peer, m));
        }
      });
      pair.b.onClose(() => {
        if (c.pair === pair) dispatch(hub.disconnect(c.peer));
      });
      pair.onClosed(() => {
        c.retryAt = clock.now() + RECONNECT_MS;
      });
      c.client.attach(pair.a);
    }
  };

  // The scripted chaos: policy changes, role changes, takeovers, partitions and cuts at seeded times.
  const events: { at: number; run: () => void }[] = [];
  const at = (t: number, run: () => void): void => {
    events.push({ at: t, run });
  };
  const script = rng.fork(3);
  let requestSeq = 0;
  const exclusiveFrom = script.range(1_500, 4_000);
  const exclusiveTo = script.range(exclusiveFrom + 3_000, activeMs - 1_500);
  at(exclusiveFrom, () => {
    dispatch(hub.setMode("exclusive"));
  });
  at(exclusiveTo, () => {
    dispatch(hub.setMode("co-edit"));
  });
  for (let k = script.range(2, 5); k > 0; k--) {
    const who = conns[script.range(0, count - 1)]!;
    at(script.range(exclusiveFrom + 300, exclusiveTo - 100), () => {
      who.client.requestTakeover(`r${requestSeq++}`);
    });
  }
  const setRole = (c: Conn, role: Role): void => {
    c.role = role;
    dispatch(hub.setRole(c.peer, role));
  };
  for (let k = script.range(1, 3); k > 0; k--) {
    const who = conns[script.range(1, count - 1)]!;
    const t = script.range(1_000, activeMs - 4_000);
    at(t, () => {
      setRole(who, "viewer");
    });
    at(t + script.range(1_500, 3_500), () => {
      setRole(who, "editor");
    });
  }
  const blockAt = script.range(2_000, activeMs - 5_000);
  at(blockAt, () => {
    dispatch(hub.setBlocked(true));
  });
  at(blockAt + script.range(1_000, 3_000), () => {
    dispatch(hub.setBlocked(false));
  });
  for (let k = script.range(1, 3); k > 0; k--) {
    const who = conns[script.range(0, count - 1)]!;
    const t = script.range(500, activeMs - 3_000);
    at(t, () => {
      who.net.partition();
    });
    at(t + script.range(1_000, 4_000), () => {
      who.net.heal();
    });
  }
  for (let k = script.range(1, 4); k > 0; k--) {
    const who = conns[script.range(0, count - 1)]!;
    at(script.range(500, activeMs - 500), () => {
      who.pair?.cut("scripted");
    });
  }
  at(activeMs, () => {
    active = false;
    for (const c of conns) c.net.heal();
  });
  events.sort((a, b) => a.at - b.at);

  const converged = (): boolean => {
    const sv = Y.encodeStateVector(hub.ydoc);
    const text = hub.text();
    return conns.every(
      (c) =>
        c.client.synced &&
        materialize(c.client.doc) === text &&
        eq(Y.encodeStateVector(c.client.doc), sv),
    );
  };

  const horizon = activeMs + 120_000;
  let t = 0;
  let next = 0;
  let stableSince = -1;
  let settledAtMs = -1;
  let reason: string | undefined;
  for (;;) {
    t += STEP_MS;
    clock.advanceTo(t);
    while (next < events.length && events[next]!.at <= t) events[next++]!.run();
    maintain();
    if (t >= activeMs && converged()) {
      if (stableSince < 0) stableSince = t;
      // Equal for three seconds in a row: nothing is still on its way.
      if (t - stableSince >= 3_000) {
        settledAtMs = stableSince;
        break;
      }
    } else stableSince = -1;
    if (t >= horizon) {
      reason = `no convergence within ${horizon} virtual ms`;
      break;
    }
  }

  const stats: ChaosStats = {
    sent: 0,
    delivered: 0,
    dropped: 0,
    duplicated: 0,
    reordered: 0,
    cut: 0,
    truncated: 0,
    links: 0,
  };
  for (const c of conns)
    for (const k of Object.keys(stats) as (keyof ChaosStats)[]) {
      stats[k] += c.net.stats[k];
    }
  if (reason === undefined) {
    const text = hub.text();
    const bad = conns.filter((c) => materialize(c.client.doc) !== text);
    if (bad.length > 0)
      reason = `replicas ${bad.map((c) => c.index).join(",")} differ from the hub`;
  }
  return {
    seed,
    clients: count,
    profile: profileName,
    ok: reason === undefined,
    reason:
      reason === undefined
        ? undefined
        : `${reason}\n${conns
            .map(
              (c) =>
                `  client ${c.index} (${c.role}, access ${c.client.access}, synced ${String(c.client.synced)}): ${JSON.stringify(materialize(c.client.doc))}`,
            )
            .join("\n")}\n  hub: ${JSON.stringify(hub.text())}`,
    hubText: hub.text(),
    stats,
    edits: conns.reduce((n, c) => n + c.client.edits, 0),
    rebuilds: conns.reduce((n, c) => n + c.client.rebuilds, 0),
    settledAtMs,
  };
}
