// Relay-signal links: generation tags keep frames of an old link away from a new one, the responder follows the
// initiator to each new generation, retired generations stay dead, and large frames never go over signals.
import { describe, expect, it } from "vitest";
import type { Link, Off } from "@postapad/protocol";
import {
  SIGNAL_LINK_FRAME_MAX,
  SignalLinks,
  decodeNudge,
  decodeSignalFrame,
  encodeNudge,
  encodeSignalFrame,
  type SignalPipe,
} from "./signal-link";

/** Two pipes joined back to back; frames wait in `queue` until `flush`. */
function pipes() {
  const listeners = {
    a: new Set<(b: Uint8Array) => void>(),
    b: new Set<(b: Uint8Array) => void>(),
  };
  const queue: { to: "a" | "b"; bytes: Uint8Array }[] = [];
  const end = (me: "a" | "b"): SignalPipe => ({
    send: (bytes) => queue.push({ to: me === "a" ? "b" : "a", bytes: bytes.slice() }),
    onMessage: (l): Off => {
      listeners[me].add(l);
      return () => listeners[me].delete(l);
    },
  });
  return {
    a: end("a"),
    b: end("b"),
    queue,
    flush() {
      while (queue.length > 0) {
        const f = queue.shift()!;
        for (const l of [...listeners[f.to]]) l(f.bytes);
      }
    },
  };
}

function collect(link: Link): { got: number[][]; closed: string[] } {
  const got: number[][] = [];
  const closed: string[] = [];
  link.onBytes((b) => got.push([...b]));
  link.onClose((r) => closed.push(r));
  return { got, closed };
}

describe("signal frames", () => {
  it("round-trip and refuse other bytes", () => {
    const f = encodeSignalFrame(0xdeadbeef, Uint8Array.of(1, 2));
    expect(decodeSignalFrame(f)).toEqual({ generation: 0xdeadbeef, frame: Uint8Array.of(1, 2) });
    expect(decodeSignalFrame(Uint8Array.of(0x53, 0, 0, 0, 1))).toBeNull(); // no frame
    expect(decodeSignalFrame(encodeSignalFrame(0, Uint8Array.of(1)))).toBeNull(); // generation 0
    expect(decodeSignalFrame(Uint8Array.of(1, 0, 0, 0, 1, 9))).toBeNull();
  });

  it("nudges carry only 8 random bytes", () => {
    const n = encodeNudge(Uint8Array.of(1, 2, 3, 4, 5, 6, 7, 8));
    expect(n).toHaveLength(9);
    expect(decodeNudge(n)).toBe("0102030405060708");
    expect(decodeNudge(Uint8Array.of(0x4e, 1))).toBeNull();
    expect(() => encodeNudge(Uint8Array.of(1))).toThrow(RangeError);
  });
});

describe("SignalLinks", () => {
  it("carries frames both ways on one generation", () => {
    const p = pipes();
    let gen = 7;
    const incoming: Link[] = [];
    const ini = new SignalLinks({ pipe: p.a, role: "initiator", randomGeneration: () => gen++ });
    new SignalLinks({ pipe: p.b, role: "responder", onIncoming: (l) => incoming.push(l) });
    const a = ini.open();
    const ra = collect(a);
    a.send(Uint8Array.of(1));
    p.flush();
    expect(incoming).toHaveLength(1);
    const rb = collect(incoming[0]!);
    incoming[0]!.send(Uint8Array.of(2));
    a.send(Uint8Array.of(3));
    p.flush();
    expect(ra.got).toEqual([[2]]);
    expect(rb.got).toEqual([[3]]); // the first frame went to the listener the session attached before
    expect(a.kind).toBe("relay-signal");
  });

  it("a new generation retires the old link on both sides; late frames of the old one are dropped", () => {
    const p = pipes();
    let gen = 1;
    const incoming: Link[] = [];
    const ini = new SignalLinks({ pipe: p.a, role: "initiator", randomGeneration: () => gen++ });
    new SignalLinks({ pipe: p.b, role: "responder", onIncoming: (l) => incoming.push(l) });
    const first = ini.open();
    const firstA = collect(first);
    first.send(Uint8Array.of(1));
    p.flush();
    const firstB = collect(incoming[0]!);
    incoming[0]!.send(Uint8Array.of(9)); // still queued when the initiator moves on
    const second = ini.open();
    expect(firstA.closed).toEqual(["replaced"]);
    const secondA = collect(second);
    second.send(Uint8Array.of(2));
    p.flush();
    expect(incoming).toHaveLength(2);
    expect(firstB.closed).toEqual(["replaced"]);
    expect(secondA.got).toEqual([]); // the frame of generation 1 did not reach generation 2
    // A replayed frame of generation 1 does not bring it back.
    p.a.send(encodeSignalFrame(1, Uint8Array.of(5)));
    p.b.send(encodeSignalFrame(1, Uint8Array.of(5)));
    p.flush();
    expect(incoming).toHaveLength(2);
  });

  it("the initiator never follows a generation it did not open", () => {
    const p = pipes();
    const ini = new SignalLinks({ pipe: p.a, role: "initiator", randomGeneration: () => 3 });
    const a = ini.open();
    const ra = collect(a);
    p.b.send(encodeSignalFrame(99, Uint8Array.of(1)));
    p.b.send(encodeSignalFrame(3, Uint8Array.of(2)));
    p.flush();
    expect(ra.got).toEqual([[2]]);
    expect(() => new SignalLinks({ pipe: p.b, role: "responder" }).open()).toThrow();
  });

  it("drops frames too large for relay signals and refuses frames over the link limit", () => {
    const p = pipes();
    const ini = new SignalLinks({ pipe: p.a, role: "initiator", randomGeneration: () => 4 });
    const a = ini.open();
    a.send(new Uint8Array(SIGNAL_LINK_FRAME_MAX + 1));
    expect(p.queue).toHaveLength(0);
    a.send(new Uint8Array(SIGNAL_LINK_FRAME_MAX));
    expect(p.queue).toHaveLength(1);
    expect(() => a.send(new Uint8Array(16385))).toThrow(RangeError);
  });

  it("stop closes the current link and ignores what comes later", () => {
    const p = pipes();
    const incoming: Link[] = [];
    const res = new SignalLinks({
      pipe: p.b,
      role: "responder",
      onIncoming: (l) => incoming.push(l),
    });
    p.a.send(encodeSignalFrame(8, Uint8Array.of(1)));
    p.flush();
    const r = collect(incoming[0]!);
    res.stop();
    expect(r.closed).toEqual(["stopped"]);
    p.a.send(encodeSignalFrame(9, Uint8Array.of(1)));
    p.flush();
    expect(incoming).toHaveLength(1);
  });

  it("shares retired generations across sessions with the same peer", () => {
    const p = pipes();
    const retired = new Set<number>();
    const incoming: Link[] = [];
    const first = new SignalLinks({
      pipe: p.b,
      role: "responder",
      retired,
      onIncoming: (l) => incoming.push(l),
    });
    p.a.send(encodeSignalFrame(5, Uint8Array.of(1)));
    p.flush();
    first.stop();
    new SignalLinks({ pipe: p.b, role: "responder", retired, onIncoming: (l) => incoming.push(l) });
    p.a.send(encodeSignalFrame(5, Uint8Array.of(2)));
    p.flush();
    expect(incoming).toHaveLength(1);
  });
});
