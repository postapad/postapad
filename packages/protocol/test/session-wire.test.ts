// Runs fixtures/session/wire.json: L2 frame encoding and decoding, and the L1 envelope.
// A later Rust implementation runs the same file.
import { describe, expect, it } from "vitest";
import {
  ACK_MAP_BITS,
  CHANNEL_NAME_MAX,
  CRYPTO_FRAME_OVERHEAD,
  DATA_HEADER_MAX,
  LINK_FRAME_MAX,
  MESSAGE_ID_MAX,
  MESSAGE_MAX,
  SEQ_MAX,
  SESSION_FRAME_MAX,
  SESSION_ID_LEN,
  SESSION_WIRE_V,
  type SessionFrame,
  SessionWireError,
  decodeSessionFrame,
  encodeSessionFrame,
  envelopeFrame,
  envelopeHandshake,
  openEnvelope,
} from "../src/session";
import {
  type JsonFrame,
  bytes,
  crypto,
  fixture,
  fromJson,
  hex,
  withZeros,
} from "./session-helpers";

function code(f: () => unknown): string {
  try {
    f();
    return "ok";
  } catch (e) {
    return e instanceof SessionWireError ? e.code : `unexpected: ${String(e)}`;
  }
}

interface WireFixture {
  version: number;
  constants: Record<string, number>;
  good: { name: string; frame: JsonFrame; hex: string; zeros?: number }[];
  bad: { name: string; hex: string; zeros?: number; error: string }[];
  badEncode: { name: string; frame: JsonFrame; zeros?: number; error: string }[];
  envelopes: {
    name: string;
    hex: string;
    zeros?: number;
    envelope:
      | { kind: "handshake"; step: number; message: string }
      | { kind: "frame"; frame: string }
      | null;
  }[];
}

const v = fixture("session/wire.json") as WireFixture;

describe("session wire fixtures", () => {
  it("pins the constants", () => {
    expect(v.version).toBe(SESSION_WIRE_V);
    expect(v.constants).toEqual({
      LINK_FRAME_MAX,
      CRYPTO_FRAME_OVERHEAD,
      SESSION_FRAME_MAX,
      CHANNEL_NAME_MAX,
      MESSAGE_ID_MAX,
      DATA_HEADER_MAX,
      MESSAGE_MAX,
      SESSION_ID_LEN,
      ACK_MAP_BITS,
      SEQ_MAX,
    });
    expect(crypto().frameOverhead()).toBe(CRYPTO_FRAME_OVERHEAD);
    expect(SESSION_FRAME_MAX).toBeLessThanOrEqual(crypto().maxPlaintextLen());
  });

  for (const c of v.good) {
    it(`good/${c.name}`, () => {
      const raw = withZeros(c.hex, c.zeros);
      const frame = fromJson(c.frame, c.zeros);
      expect(hex(encodeSessionFrame(frame))).toBe(hex(raw));
      expect(decodeSessionFrame(raw)).toEqual(frame);
      expect(hex(encodeSessionFrame(decodeSessionFrame(raw)))).toBe(hex(raw));
    });
  }

  for (const c of v.bad) {
    it(`bad/${c.name}`, () => {
      expect(code(() => decodeSessionFrame(withZeros(c.hex, c.zeros)))).toBe(c.error);
    });
  }

  for (const c of v.badEncode) {
    it(`badEncode/${c.name}`, () => {
      expect(code(() => encodeSessionFrame(fromJson(c.frame, c.zeros)))).toBe(c.error);
    });
  }

  for (const c of v.envelopes) {
    it(`envelope/${c.name}`, () => {
      const raw = withZeros(c.hex, c.zeros);
      const env = openEnvelope(raw);
      if (c.envelope === null) {
        expect(env).toBeNull();
        return;
      }
      if (c.envelope.kind === "handshake") {
        expect(env).toEqual({
          kind: "handshake",
          step: c.envelope.step,
          message: bytes(c.envelope.message),
        });
        expect(hex(envelopeHandshake(c.envelope.step, bytes(c.envelope.message)))).toBe(hex(raw));
      } else {
        expect(env).toEqual({ kind: "frame", frame: bytes(c.envelope.frame) });
        expect(hex(envelopeFrame(bytes(c.envelope.frame)))).toBe(hex(raw));
      }
    });
  }
});

describe("session wire, beyond the fixtures", () => {
  it("decoded data payloads do not alias the input", () => {
    const raw = encodeSessionFrame({
      t: "data",
      channel: "a",
      seq: 1,
      id: "",
      payload: bytes("0102"),
    });
    const f = decodeSessionFrame(raw);
    raw[raw.length - 1] = 0xff;
    expect(f.t === "data" && hex(f.payload)).toBe("0102");
  });

  it("round-trips every ack map bit", () => {
    for (let bit = 0; bit < ACK_MAP_BITS; bit++) {
      const frame: SessionFrame = {
        t: "ack",
        acks: [{ channel: "x", next: 10, have: [11 + bit] }],
      };
      expect(decodeSessionFrame(encodeSessionFrame(frame))).toEqual(frame);
    }
  });

  it("carries the largest message with the longest channel and id", () => {
    const frame: SessionFrame = {
      t: "data",
      channel: "a".repeat(CHANNEL_NAME_MAX),
      seq: SEQ_MAX,
      id: "z".repeat(MESSAGE_ID_MAX),
      payload: new Uint8Array(MESSAGE_MAX),
    };
    const raw = encodeSessionFrame(frame);
    expect(raw.length).toBe(SESSION_FRAME_MAX);
    expect(decodeSessionFrame(raw)).toEqual(frame);
    expect(
      code(() => encodeSessionFrame({ ...frame, payload: new Uint8Array(MESSAGE_MAX + 1) })),
    ).toBe("too-large");
  });
});
