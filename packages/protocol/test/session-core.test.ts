// Runs fixtures/session/scenarios.json against the sans-IO session state machine (L2 resume, L3 channels):
// replay, reorder, windows, retransmission, link switching, liveness and closing. A later Rust
// implementation runs the same file.
import { describe, expect, it } from "vitest";
import {
  type CoreAction,
  type CoreConfig,
  DEFAULT_CORE_CONFIG,
  DONE_IDS_MAX,
  SessionCore,
  SessionSendError,
  decodeSessionFrame,
  encodeSessionFrame,
} from "../src/session";
import { type JsonFrame, bytes, fixture, fromJson, hex, toJson } from "./session-helpers";

type JsonAction =
  | { tx: JsonFrame }
  | { deliver: { channel: string; id: string; payload: string } }
  | { acked: { channel: string; id: string } }
  | { state: string }
  | { closed: string }
  | { linkDead: true };

interface Step {
  at: number;
  op: "open" | "send" | "linkUp" | "linkDown" | "receive" | "tick" | "close";
  channel?: string;
  id?: string;
  payload?: string;
  payloadZeros?: number;
  count?: number;
  frame?: JsonFrame;
  hex?: string;
  expect: JsonAction[];
  result?: { id: string; status: string };
  error?: string;
  deadline?: number | null;
}

interface Scenarios {
  sid: string;
  defaultConfig: CoreConfig;
  scenarios: { name: string; purpose: string; config?: Partial<CoreConfig>; steps: Step[] }[];
}

function toJsonAction(a: CoreAction): JsonAction {
  switch (a.type) {
    case "tx":
      return { tx: toJson(decodeSessionFrame(a.frame)) };
    case "deliver":
      return { deliver: { channel: a.channel, id: a.id, payload: hex(a.payload) } };
    case "acked":
      return { acked: { channel: a.channel, id: a.id } };
    case "state":
      return { state: a.state };
    case "closed":
      return { closed: a.reason };
    case "link-dead":
      return { linkDead: true };
  }
}

function payloadOf(s: Step): Uint8Array {
  const head = bytes(s.payload ?? "");
  const out = new Uint8Array(head.length + (s.payloadZeros ?? 0));
  out.set(head);
  return out;
}

function runStep(core: SessionCore, s: Step): void {
  switch (s.op) {
    case "open": {
      const names =
        s.count === undefined
          ? [s.channel!]
          : Array.from({ length: s.count }, (_, i) => `${s.channel!}${i}`);
      let error = "ok";
      for (const name of names) {
        try {
          core.open(name);
        } catch (e) {
          error = e instanceof SessionSendError ? e.code : `unexpected: ${String(e)}`;
          break;
        }
      }
      expect(error).toBe(s.error ?? "ok");
      break;
    }
    case "send": {
      let result: unknown;
      let error = "ok";
      try {
        result = core.send(s.channel!, s.id, payloadOf(s), s.at);
      } catch (e) {
        error = e instanceof SessionSendError ? e.code : `unexpected: ${String(e)}`;
      }
      expect(error).toBe(s.error ?? "ok");
      if (s.result) expect(result).toEqual(s.result);
      break;
    }
    case "linkUp":
      core.linkUp(s.at);
      break;
    case "linkDown":
      core.linkDown();
      break;
    case "receive":
      core.receive(s.frame ? encodeSessionFrame(fromJson(s.frame)) : bytes(s.hex ?? ""), s.at);
      break;
    case "tick":
      core.tick(s.at);
      break;
    case "close":
      core.close();
      break;
  }
}

const v = fixture("session/scenarios.json") as Scenarios;

describe("session state machine scenarios", () => {
  it("uses the default config", () => {
    expect(v.defaultConfig).toEqual(DEFAULT_CORE_CONFIG);
  });

  for (const sc of v.scenarios) {
    it(sc.name, () => {
      const core = new SessionCore(bytes(v.sid), sc.config);
      sc.steps.forEach((s, i) => {
        runStep(core, s);
        const label = `${sc.name} step ${i} (${s.op} at ${s.at})`;
        expect(core.drain().map(toJsonAction), label).toEqual(s.expect);
        if (s.deadline !== undefined)
          expect(core.nextDeadline(), `${label} deadline`).toBe(s.deadline);
      });
    });
  }
});

describe("session state machine, beyond the scenarios", () => {
  const sid = bytes("000102030405060708090a0b0c0d0e0f");
  const peer = bytes("101112131415161718191a1b1c1d1e1f");
  const hello = (seen: boolean) =>
    encodeSessionFrame({ t: "hello", v: 1, seen, sid: peer, acks: [] });

  function openCore(config?: Partial<CoreConfig>): SessionCore {
    const core = new SessionCore(sid, config);
    core.open("transfer");
    core.linkUp(0);
    core.receive(hello(true), 0);
    core.drain();
    return core;
  }

  it("rejects bad construction", () => {
    expect(() => new SessionCore(new Uint8Array(15))).toThrow(RangeError);
    expect(() => new SessionCore(sid, { window: 0 })).toThrow(RangeError);
    expect(() => new SessionCore(sid, { window: 65 })).toThrow(RangeError);
  });

  it("delivers a shuffled stream exactly once and in order", () => {
    // Deterministic shuffle with duplicates: every seq arrives 1-3 times in a scrambled order.
    const core = openCore();
    const n = 200;
    const order: number[] = [];
    let x = 7;
    for (let base = 0; base < n; base += 32) {
      const chunk: number[] = [];
      for (let s = base; s < Math.min(n, base + 32); s++)
        for (let k = 0; k <= s % 3; k++) chunk.push(s);
      for (let i = chunk.length - 1; i > 0; i--) {
        x = (x * 1103515245 + 12345) % 2147483648;
        const j = x % (i + 1);
        [chunk[i], chunk[j]] = [chunk[j]!, chunk[i]!];
      }
      order.push(...chunk);
    }
    const delivered: string[] = [];
    for (const seq of order) {
      core.receive(
        encodeSessionFrame({
          t: "data",
          channel: "transfer",
          seq,
          id: "",
          payload: new Uint8Array([seq & 0xff]),
        }),
        1,
      );
      for (const a of core.drain()) if (a.type === "deliver") delivered.push(a.id);
    }
    expect(delivered).toEqual(Array.from({ length: n }, (_, i) => `#${i}`));
  });

  it("forgets the oldest acknowledged ids beyond the limit", () => {
    const core = openCore();
    const ids = DONE_IDS_MAX + 1;
    for (let i = 0; i < ids; i++) {
      core.send("transfer", `m${i}`, new Uint8Array(0), 1);
      core.receive(
        encodeSessionFrame({ t: "ack", acks: [{ channel: "transfer", next: i + 1, have: [] }] }),
        1,
      );
      core.drain();
    }
    expect(core.send("transfer", "m1", new Uint8Array(0), 2).status).toBe("done");
    expect(core.send("transfer", "m0", new Uint8Array(0), 2).status).toBe("new");
  });

  it("does nothing once closed", () => {
    const core = openCore();
    core.close();
    core.drain();
    core.linkUp(5);
    core.receive(hello(false), 5);
    core.tick(100000);
    expect(core.drain()).toEqual([]);
    expect(core.state).toBe("closed");
    expect(() => core.send("transfer", undefined, new Uint8Array(0), 6)).toThrow(SessionSendError);
  });
});
