// Shared helpers for the session tests: a manual clock, hex, fixture loading and the crypto build.
import { readFileSync } from "node:fs";
import * as wasm from "../../crypto-wasm/wasm/postapad_crypto.js";
import type { SessionClock, SessionCrypto, SessionFrame } from "../src/session";

let ready = false;

/** The committed WebAssembly build, initialised once. */
export function crypto(): typeof wasm & SessionCrypto {
  if (!ready) {
    wasm.initSync({
      module: readFileSync(
        new URL("../../crypto-wasm/wasm/postapad_crypto_bg.wasm", import.meta.url),
      ),
    });
    ready = true;
  }
  return wasm;
}

export const hex = (b: Uint8Array): string => Buffer.from(b).toString("hex");
export const bytes = (h: string): Uint8Array => new Uint8Array(Buffer.from(h, "hex"));
export const utf8 = (s: string): Uint8Array => new TextEncoder().encode(s);
export const text = (b: Uint8Array): string => new TextDecoder().decode(b);

/** Parsed JSON of a file under fixtures/; callers cast it to the shape they read. */
export function fixture(path: string): unknown {
  return JSON.parse(readFileSync(new URL(`../../../fixtures/${path}`, import.meta.url), "utf8"));
}

interface Timer {
  at: number;
  order: number;
  fn: () => void;
}

/** A clock that only moves when told to; due timers run in time order, ties in scheduling order. */
export class ManualClock implements SessionClock {
  private t: number;
  private order = 0;
  private timers: Timer[] = [];

  constructor(start = 1_000_000) {
    this.t = start;
  }

  now(): number {
    return this.t;
  }

  setTimer(fn: () => void, ms: number): () => void {
    const timer: Timer = { at: this.t + Math.max(0, ms), order: this.order++, fn };
    this.timers.push(timer);
    return () => {
      this.timers = this.timers.filter((x) => x !== timer);
    };
  }

  get pending(): number {
    return this.timers.length;
  }

  /** Moves time forward by `ms`, running every timer that falls due on the way. */
  advance(ms: number, between?: () => void): void {
    const end = this.t + ms;
    for (;;) {
      const next = this.timers
        .filter((x) => x.at <= end)
        .sort((a, b) => a.at - b.at || a.order - b.order)[0];
      if (!next) break;
      this.timers = this.timers.filter((x) => x !== next);
      this.t = Math.max(this.t, next.at);
      next.fn();
      between?.();
    }
    this.t = end;
  }
}

export type JsonFrame =
  | { t: "hello"; v: number; seen: boolean; sid: string; acks: JsonAck[] }
  | { t: "data"; channel: string; seq: number; id: string; payload: string }
  | { t: "ack"; acks: JsonAck[] }
  | { t: "close"; code: number }
  | { t: "ping" }
  | { t: "pong" };
interface JsonAck {
  channel: string;
  next: number;
  have: number[];
}

export const withZeros = (h: string, zeros = 0): Uint8Array => {
  const b = bytes(h);
  const out = new Uint8Array(b.length + zeros);
  out.set(b);
  return out;
};

/** JSON form → frame; `zeros` extends a data payload. */
export function fromJson(f: JsonFrame, zeros = 0): SessionFrame {
  switch (f.t) {
    case "hello":
      return { ...f, sid: bytes(f.sid) };
    case "data":
      return { ...f, payload: withZeros(f.payload, zeros) };
    default:
      return f;
  }
}

/** Frame → JSON form (payloads and ids as hex). */
export function toJson(f: SessionFrame): JsonFrame {
  switch (f.t) {
    case "hello":
      return { ...f, sid: hex(f.sid) };
    case "data":
      return { ...f, payload: hex(f.payload) };
    default:
      return f;
  }
}
