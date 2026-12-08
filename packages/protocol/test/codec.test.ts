import { describe, expect, it } from "vitest";
import {
  FORWARD_PAYLOAD_MAX,
  ForwardError,
  MAX_TEXT_FRAME,
  ProtocolError,
  checkMsgId,
  decodeBase64,
  decodeBase64Url,
  decodeClientMessage,
  decodeForwardFrame,
  encodeBase64,
  encodeBase64Url,
  encodeClientMessage,
  encodeForwardFrame,
  msgIdFrom,
  nameplateRoom,
  newMsgId,
  pairRoom,
  utf8Length,
} from "../src/index";

function codeOf(f: () => unknown): string | undefined {
  try {
    f();
  } catch (e) {
    return e instanceof ProtocolError ? e.code : "other";
  }
  return undefined;
}

describe("message ids", () => {
  it("builds canonical ULIDs (same values as the Rust crate)", () => {
    expect(msgIdFrom(0, new Uint8Array(10))).toBe("00000000000000000000000000");
    expect(msgIdFrom(0xffffffffffff, new Uint8Array(10).fill(255))).toBe(
      "7ZZZZZZZZZZZZZZZZZZZZZZZZZ",
    );
    const id = newMsgId();
    expect(checkMsgId(id)).toBeNull();
    expect(newMsgId()).not.toBe(id);
  });

  it("orders by time", () => {
    const a = msgIdFrom(1_700_000_000_000, new Uint8Array(10).fill(255));
    const b = msgIdFrom(1_700_000_000_001, new Uint8Array(10));
    expect(a < b).toBe(true);
  });
});

describe("base64", () => {
  it("round-trips every length and rejects non-canonical text", () => {
    for (let n = 0; n < 10; n++) {
      const bytes = Uint8Array.from({ length: n }, (_, i) => (i * 37 + 11) & 255);
      expect(decodeBase64(encodeBase64(bytes))).toEqual(bytes);
      expect(decodeBase64Url(encodeBase64Url(bytes))).toEqual(bytes);
    }
    expect(decodeBase64("QR==")).toBeNull();
    expect(decodeBase64("QQ=")).toBeNull();
    expect(decodeBase64("Q===")).toBeNull();
    expect(decodeBase64Url("QQ==")).toBeNull();
  });
});

describe("codec", () => {
  it("rejects frames over the size limit by UTF-8 length", () => {
    expect(codeOf(() => decodeClientMessage("x".repeat(MAX_TEXT_FRAME + 1)))).toBe("too-large");
    // 한 = 3 bytes in UTF-8 but one UTF-16 unit.
    const korean = "한".repeat(Math.floor(MAX_TEXT_FRAME / 3) + 1);
    expect(utf8Length(korean)).toBeGreaterThan(MAX_TEXT_FRAME);
    expect(codeOf(() => decodeClientMessage(korean))).toBe("too-large");
    expect(utf8Length("😀")).toBe(4);
  });

  it("never quotes the frame in errors", () => {
    const secret = "hunter2-SECRET";
    for (const text of [
      `{"t":"hello","v":1,"client":"x","auth":"${secret}"}`,
      `{"t":"hello","v":1,"client":"x","auth":{"token":"a ${secret}"}}`,
      `{"t":"${secret}"}`,
      `{"t":"signal","id":"01JEX4Q8M2Z7T3V5W9Y0A1B2C3","room":"nameplate:1","body":"${secret}"}`,
    ]) {
      try {
        decodeClientMessage(text);
        expect.unreachable();
      } catch (e) {
        expect(String(e)).not.toContain(secret);
        expect(JSON.stringify(e)).not.toContain(secret);
      }
    }
  });

  it("validates what it encodes", () => {
    expect(() =>
      encodeClientMessage({ t: "join", id: "not-an-id", room: nameplateRoom("42") }),
    ).toThrow(ProtocolError);
    expect(
      encodeClientMessage({
        t: "join",
        id: "01JEX4Q8M2Z7T3V5W9Y0A1B2C3",
        room: pairRoom(new Uint8Array(32)),
      }),
    ).toBe(
      '{"t":"join","id":"01JEX4Q8M2Z7T3V5W9Y0A1B2C3","room":"pair:AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA"}',
    );
  });
});

describe("forwarder frames", () => {
  it("enforces the payload limit", () => {
    const frame = {
      roomHash: new Uint8Array(16),
      peer: 1,
      payload: new Uint8Array(FORWARD_PAYLOAD_MAX),
    };
    const bytes = encodeForwardFrame(frame);
    expect(decodeForwardFrame(bytes).payload.length).toBe(FORWARD_PAYLOAD_MAX);
    const over = new Uint8Array(bytes.length + 1);
    over.set(bytes);
    expect(() => decodeForwardFrame(over)).toThrow(ForwardError);
    expect(() =>
      encodeForwardFrame({ ...frame, payload: new Uint8Array(FORWARD_PAYLOAD_MAX + 1) }),
    ).toThrow(ForwardError);
    expect(() => encodeForwardFrame({ ...frame, payload: new Uint8Array(0) })).toThrow(
      ForwardError,
    );
  });
});
