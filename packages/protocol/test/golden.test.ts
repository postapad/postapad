// Runs the golden frames in fixtures/protocol/. The Rust crate runs the same files
// (crates/postapad-protocol/tests/golden.rs).

import { readFileSync, readdirSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import {
  CLIENT_TAGS,
  ERROR_CODES,
  FATAL_ERROR_CODES,
  ForwardError,
  MIN_PROTOCOL_V,
  PEER_STATES,
  PROTOCOL_V,
  ProtocolError,
  RELAY_TAGS,
  decodeClientMessage,
  decodeForwardFrame,
  decodeRelayMessage,
  encodeClientMessage,
  encodeForwardFrame,
  encodeRelayMessage,
  isFatal,
  roomHash,
  type ErrorCode,
  type PeerState,
} from "../src/index";

const dir = fileURLToPath(new URL("../../../fixtures/protocol", import.meta.url));

function text(name: string): string {
  const t = readFileSync(join(dir, name), "utf8");
  expect(t.endsWith("\n"), `${name}: final newline`).toBe(true);
  expect(t.includes("\r"), `${name}: carriage return`).toBe(false);
  return t;
}

function lines(name: string): string[] {
  return text(name).slice(0, -1).split("\n");
}

function json(name: string): unknown {
  return JSON.parse(text(name));
}

type Side = "client" | "relay";

function roundTrip(side: Side, line: string): string {
  return side === "client"
    ? encodeClientMessage(decodeClientMessage(line))
    : encodeRelayMessage(decodeRelayMessage(line));
}

function hex(s: string): Uint8Array {
  const out = new Uint8Array(s.length / 2);
  for (let i = 0; i < out.length; i++) out[i] = parseInt(s.slice(2 * i, 2 * i + 2), 16);
  return out;
}

function toHex(b: Uint8Array): string {
  return Array.from(b, (x) => x.toString(16).padStart(2, "0")).join("");
}

interface Vocabulary {
  protocolV: number;
  minProtocolV: number;
  clientTags: string[];
  relayTags: string[];
  errorCodes: string[];
  fatalErrorCodes: string[];
  peerStates: string[];
}

// Exhaustive over the generated unions: a new member in Rust fails typecheck here until it is added.
const ALL_CODES: Record<ErrorCode, true> = {
  "bad-version": true,
  "auth-required": true,
  "auth-failed": true,
  "rate-limited": true,
  "too-large": true,
  "room-full": true,
  "unknown-room": true,
  "unknown-peer": true,
  "nameplate-expired": true,
  "forward-disabled": true,
  "quota-exceeded": true,
  "bad-message": true,
  internal: true,
};
const ALL_STATES: Record<PeerState, true> = { joined: true, away: true, resumed: true, left: true };

describe("protocol golden frames", () => {
  it("knows every fixture file", () => {
    expect(readdirSync(dir).sort()).toEqual([
      "bad.json",
      "client.ndjson",
      "edge.json",
      "forward.json",
      "lenient.json",
      "relay.ndjson",
      "vocabulary.json",
    ]);
  });

  it("matches the vocabulary", () => {
    const v = json("vocabulary.json") as Vocabulary;
    expect(v.protocolV).toBe(PROTOCOL_V);
    expect(v.minProtocolV).toBe(MIN_PROTOCOL_V);
    expect(v.clientTags).toEqual(CLIENT_TAGS);
    expect(v.relayTags).toEqual(RELAY_TAGS);
    expect(v.errorCodes).toEqual(ERROR_CODES);
    expect(v.errorCodes.sort()).toEqual(Object.keys(ALL_CODES).sort());
    expect(v.fatalErrorCodes).toEqual(FATAL_ERROR_CODES);
    expect(ERROR_CODES.filter(isFatal)).toEqual(FATAL_ERROR_CODES);
    expect(v.peerStates).toEqual(PEER_STATES);
    expect(v.peerStates.sort()).toEqual(Object.keys(ALL_STATES).sort());
  });

  for (const [file, side, tags] of [
    ["client.ndjson", "client", CLIENT_TAGS],
    ["relay.ndjson", "relay", RELAY_TAGS],
  ] as const) {
    it(`${file}: every line round-trips byte for byte and every tag is covered`, () => {
      const seen = new Set<string>();
      for (const line of lines(file)) {
        expect(roundTrip(side, line), line).toBe(line);
        seen.add((JSON.parse(line) as { t: string }).t);
      }
      expect([...seen].sort()).toEqual([...tags].sort());
    });
  }

  it("relay.ndjson covers every error code and peer state", () => {
    const relay = text("relay.ndjson");
    for (const c of ERROR_CODES) expect(relay).toContain(`"code":"${c}"`);
    for (const s of PEER_STATES) expect(relay).toContain(`"state":"${s}"`);
  });

  it("encodes lenient input canonically", () => {
    for (const c of json("lenient.json") as {
      name: string;
      side: Side;
      text: string;
      canonical: string;
    }[]) {
      expect(roundTrip(c.side, c.text), c.name).toBe(c.canonical);
    }
  });

  it("rejects bad frames with their code", () => {
    for (const c of json("bad.json") as {
      name: string;
      side: Side;
      text: string;
      code: string;
    }[]) {
      let error: unknown;
      try {
        roundTrip(c.side, c.text);
      } catch (e) {
        error = e;
      }
      expect(error, c.name).toBeInstanceOf(ProtocolError);
      expect((error as ProtocolError).code, c.name).toBe(c.code);
    }
  });

  it("accepts frames exactly at a limit", () => {
    for (const c of json("edge.json") as { name: string; side: Side; text: string }[]) {
      expect(roundTrip(c.side, c.text), c.name).toBe(c.text);
    }
  });

  it("forwarder frames and room hashes", async () => {
    const f = json("forward.json") as {
      roomHashes: { room: string; hash: string }[];
      frames: { name: string; room: string; peer: number; payload: string; frame: string }[];
      bad: { name: string; frame: string; error: string }[];
    };
    for (const r of f.roomHashes) expect(toHex(await roomHash(r.room)), r.room).toBe(r.hash);
    for (const c of f.frames) {
      const frame = { roomHash: await roomHash(c.room), peer: c.peer, payload: hex(c.payload) };
      const bytes = encodeForwardFrame(frame);
      expect(toHex(bytes), c.name).toBe(c.frame);
      expect(decodeForwardFrame(bytes), c.name).toEqual(frame);
    }
    for (const c of f.bad) {
      let error: unknown;
      try {
        decodeForwardFrame(hex(c.frame));
      } catch (e) {
        error = e;
      }
      expect(error, c.name).toBeInstanceOf(ForwardError);
      expect((error as ForwardError).kind, c.name).toBe(c.error);
    }
  });
});
