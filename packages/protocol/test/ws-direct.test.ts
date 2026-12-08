// The direct WebSocket link to a Postapad server: opening message, invite key, info parsing and the link over a fake
// socket (docs/SERVER.md sections 1-2).
import { createHash } from "node:crypto";
import { describe, expect, it } from "vitest";
import {
  WS_DIRECT_CLOSE,
  WsDirectConnectFailed,
  connectWsDirect,
  encodeWsDirectOpening,
  keyFromHex,
  keyToHex,
  parseServerInfo,
  sameFingerprint,
  serverInvitePsk,
  type WsDirectSocket,
} from "../src";

const KEY = Uint8Array.from({ length: 32 }, (_, i) => i * 7);

class FakeSocket implements WsDirectSocket {
  onopen: (() => void) | null = null;
  onmessage: ((event: { data: unknown }) => void) | null = null;
  onclose: ((event: { code: number; reason: string }) => void) | null = null;
  onerror: ((event: unknown) => void) | null = null;
  sent: (string | Uint8Array)[] = [];
  closedWith: number | undefined | null = null;
  send(data: string | Uint8Array): void {
    this.sent.push(data);
  }
  close(code?: number): void {
    this.closedWith = code;
  }
}

function manualTimer() {
  const timers: { fn: () => void; cancelled: boolean }[] = [];
  return {
    timers,
    setTimer: (fn: () => void) => {
      const t = { fn, cancelled: false };
      timers.push(t);
      return () => {
        t.cancelled = true;
      };
    },
    fire: () => {
      for (const t of timers) if (!t.cancelled) t.fn();
    },
  };
}

describe("ws-direct wire", () => {
  it("encodes both openings exactly", () => {
    expect(encodeWsDirectOpening({ kind: "invite" })).toBe('{"t":"hello","v":1,"invite":true}');
    expect(encodeWsDirectOpening({ kind: "member", publicKey: KEY })).toBe(
      `{"t":"hello","v":1,"key":"${keyToHex(KEY)}"}`,
    );
    expect(() => encodeWsDirectOpening({ kind: "member", publicKey: KEY.slice(1) })).toThrow();
  });

  it("round-trips keys through hex and refuses anything else", () => {
    expect(keyFromHex(keyToHex(KEY))).toEqual(KEY);
    expect(keyFromHex(keyToHex(KEY).toUpperCase())).toEqual(KEY);
    for (const bad of ["", "zz".repeat(32), "ab".repeat(31), 42, null])
      expect(keyFromHex(bad)).toBeNull();
  });

  it("derives the invite key from the server key", async () => {
    const expected = createHash("sha256")
      .update(Buffer.concat([Buffer.from("postapad-server-invite-v1"), Buffer.from(KEY)]))
      .digest();
    expect(await serverInvitePsk(KEY)).toEqual(new Uint8Array(expected));
  });

  it("parses /v1/info and refuses what it does not understand", () => {
    const ok = { serverApi: 1, protocolV: 1, publicKey: keyToHex(KEY), fingerprint: "12345 67890" };
    expect(parseServerInfo(ok)?.publicKey).toEqual(KEY);
    for (const bad of [
      null,
      {},
      { ...ok, publicKey: "x" },
      { ...ok, serverApi: "1" },
      { ...ok, fingerprint: "" },
    ])
      expect(parseServerInfo(bad)).toBeNull();
  });

  it("compares fingerprints by their digits", () => {
    expect(sameFingerprint("12345 67890", "12345-67890")).toBe(true);
    expect(sameFingerprint("12345 67890", "12345 67891")).toBe(false);
    expect(sameFingerprint("", "")).toBe(false);
  });
});

describe("ws-direct link", () => {
  it("sends the opening first, then carries binary frames both ways", async () => {
    const sock = new FakeSocket();
    const t = manualTimer();
    const pending = connectWsDirect({
      createSocket: () => sock,
      opening: { kind: "invite" },
      setTimer: t.setTimer,
    });
    sock.onopen?.();
    const link = await pending;
    expect(link.kind).toBe("ws-direct");
    expect(sock.sent).toEqual(['{"t":"hello","v":1,"invite":true}']);
    const got: Uint8Array[] = [];
    link.onBytes((b) => got.push(b));
    sock.onmessage?.({ data: new Uint8Array([1, 2]).buffer });
    sock.onmessage?.({ data: "text is ignored" });
    sock.onmessage?.({ data: new Uint8Array(16385) });
    expect(got).toEqual([new Uint8Array([1, 2])]);
    link.send(new Uint8Array([9]));
    expect(sock.sent[1]).toEqual(new Uint8Array([9]));
    expect(() => {
      link.send(new Uint8Array(16385));
    }).toThrow(RangeError);
    // The connect timer was cancelled by the open.
    t.fire();
    expect(sock.closedWith).toBeNull();
  });

  it("reports the server's close code and reason", async () => {
    const sock = new FakeSocket();
    const pending = connectWsDirect({
      createSocket: () => sock,
      opening: { kind: "member", publicKey: KEY },
      setTimer: manualTimer().setTimer,
    });
    sock.onopen?.();
    const link = await pending;
    const reasons: string[] = [];
    link.onClose((r) => reasons.push(r));
    sock.onclose?.({ code: WS_DIRECT_CLOSE.removed, reason: "removed" });
    expect(reasons).toEqual(["removed"]);
    expect(link.closeCode).toBe(4403);
    link.send(new Uint8Array([1]));
    expect(sock.sent).toHaveLength(1);
  });

  it("rejects when the socket closes before it opens, or never opens", async () => {
    const refused = new FakeSocket();
    const a = connectWsDirect({
      createSocket: () => refused,
      opening: { kind: "invite" },
      setTimer: manualTimer().setTimer,
    });
    refused.onclose?.({ code: 1006, reason: "" });
    await expect(a).rejects.toMatchObject({ kind: "refused", code: 1006 });

    const silent = new FakeSocket();
    const t = manualTimer();
    const b = connectWsDirect({
      createSocket: () => silent,
      opening: { kind: "invite" },
      setTimer: t.setTimer,
    });
    t.fire();
    await expect(b).rejects.toBeInstanceOf(WsDirectConnectFailed);
    expect(silent.closedWith).toBeUndefined();
    // A late open after the timeout sends nothing.
    silent.onopen?.();
    expect(silent.sent).toEqual([]);
  });
});
