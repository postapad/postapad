// Runs the language-neutral vectors in fixtures/crypto/ through the committed WebAssembly build and
// its JavaScript glue. The Rust tests (crates/postapad-crypto/tests/vectors.rs) run the same files
// natively; both must agree byte for byte.
import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import {
  Handshake,
  Pake,
  type SecureChannel,
  codePassword,
  fingerprint,
  frameOverhead,
  generatePrivateKey,
  initSync,
  invitePassword,
  maxPlaintextLen,
  pairKey,
  pairRoom,
  pakePsk,
  publicKey,
  sessionVersion,
} from "../wasm/postapad_crypto.js";

initSync({ module: readFileSync(new URL("../wasm/postapad_crypto_bg.wasm", import.meta.url)) });

type Json = Record<string, unknown>;

const load = (name: string): Json =>
  JSON.parse(
    readFileSync(new URL(`../../../fixtures/crypto/${name}`, import.meta.url), "utf8"),
  ) as Json;

const hex = (b: Uint8Array): string => Buffer.from(b).toString("hex");
const bytes = (h: string): Uint8Array => new Uint8Array(Buffer.from(h, "hex"));
const str = (v: Json, k: string): string => {
  const x = v[k];
  if (typeof x !== "string") throw new Error(`missing string ${k}`);
  return x;
};
const b = (v: Json, k: string): Uint8Array => bytes(str(v, k));
const list = (v: Json, k: string): Json[] => {
  const x = v[k];
  if (!Array.isArray(x)) throw new Error(`missing array ${k}`);
  return x as Json[];
};

/** The error code a call throws, or "ok". */
function code(f: () => unknown): string {
  try {
    f();
    return "ok";
  } catch (e) {
    return e instanceof Error ? e.message : String(e);
  }
}

describe("derive", () => {
  const v = load("derive.json");
  const key = (label: string) => {
    const k = list(v, "keys").find((x) => x.label === label);
    if (!k) throw new Error(label);
    return { priv: b(k, "private"), pub: b(k, "public") };
  };

  it("public keys", () => {
    for (const k of list(v, "keys")) expect(hex(publicKey(b(k, "private")))).toBe(str(k, "public"));
  });

  it("code and invite passwords", () => {
    for (const c of list(v, "codePasswords")) {
      const p = codePassword(str(c, "nameplate"), str(c, "digits"));
      expect(hex(p)).toBe(str(c, "password"));
      expect(new TextDecoder().decode(p)).toBe(str(c, "text"));
    }
    for (const c of list(v, "badCodePasswords")) {
      expect(code(() => codePassword(str(c, "nameplate"), str(c, "digits")))).toBe(str(c, "error"));
    }
    for (const c of list(v, "invitePasswords")) {
      expect(hex(invitePassword(str(c, "nameplate"), b(c, "secret")))).toBe(str(c, "password"));
    }
    for (const c of list(v, "badInvitePasswords")) {
      expect(code(() => invitePassword(str(c, "nameplate"), b(c, "secret")))).toBe(str(c, "error"));
    }
  });

  it("psk, pair keys, rooms, fingerprints", () => {
    for (const c of list(v, "pakePsk")) expect(hex(pakePsk(b(c, "pakeKey")))).toBe(str(c, "psk"));
    for (const c of list(v, "pairKeys")) {
      const l = key(str(c, "local"));
      const r = key(str(c, "remote"));
      expect(hex(pairKey(l.priv, r.pub))).toBe(str(c, "pairKey"));
      expect(hex(pairKey(r.priv, l.pub))).toBe(str(c, "pairKey"));
    }
    for (const c of list(v, "badPairKeys")) {
      expect(code(() => pairKey(b(c, "localPrivate"), b(c, "remotePublic")))).toBe(str(c, "error"));
    }
    for (const c of list(v, "rooms"))
      expect(pairRoom(b(c, "pairKey"), str(c, "day"))).toBe(str(c, "room"));
    for (const c of list(v, "badRooms")) {
      expect(code(() => pairRoom(b(c, "pairKey"), str(c, "day")))).toBe(str(c, "error"));
    }
    for (const c of list(v, "fingerprints")) {
      expect(fingerprint(b(c, "public"))).toBe(str(c, "fingerprint"));
    }
  });

  it("fresh keys and constants", () => {
    const a = generatePrivateKey();
    expect(a).toHaveLength(32);
    expect(hex(a)).not.toBe(hex(generatePrivateKey()));
    expect(sessionVersion()).toBe(1);
    expect(maxPlaintextLen() + frameOverhead()).toBe(65536);
  });
});

describe("spake2", () => {
  const v = load("spake2.json");

  it("matching passwords agree on the key", () => {
    for (const c of list(v, "cases")) {
      const a = Pake.startWithSeedForTests(b(c, "password"), b(c, "seedA"));
      const bb = Pake.startWithSeedForTests(b(c, "password"), b(c, "seedB"));
      expect(hex(a.message)).toBe(str(c, "messageA"));
      expect(hex(bb.message)).toBe(str(c, "messageB"));
      expect(hex(a.finish(b(c, "messageB")))).toBe(str(c, "key"));
      expect(hex(bb.finish(b(c, "messageA")))).toBe(str(c, "key"));
      expect(code(() => a.finish(b(c, "messageB")))).toBe("bad-state");
      a.free();
      bb.free();
    }
  });

  it("different passwords give different keys; bad input fails", () => {
    for (const c of list(v, "mismatch")) {
      const a = Pake.startWithSeedForTests(b(c, "passwordA"), b(c, "seedA"));
      const bb = Pake.startWithSeedForTests(b(c, "passwordB"), b(c, "seedB"));
      expect(hex(a.finish(b(c, "messageB")))).toBe(str(c, "keyA"));
      expect(hex(bb.finish(b(c, "messageA")))).toBe(str(c, "keyB"));
    }
    for (const c of list(v, "badInbound")) {
      const a = Pake.startWithSeedForTests(b(c, "password"), b(c, "seed"));
      expect(
        code(() => a.finish(b(c, "inbound"))),
        str(c, "name"),
      ).toBe(str(c, "error"));
    }
    for (const c of list(v, "badStart")) {
      expect(code(() => Pake.startWithSeedForTests(b(c, "password"), b(c, "seed")))).toBe(
        str(c, "error"),
      );
    }
  });

  it("fresh runs agree", () => {
    const pw = codePassword("42", "123456");
    const x = Pake.start(pw);
    const y = Pake.start(pw);
    expect(hex(x.message)).not.toBe(hex(y.message));
    const [mx, my] = [x.message, y.message];
    expect(hex(x.finish(my))).toBe(hex(y.finish(mx)));
  });
});

function build(initiator: boolean, s: Json): Handshake {
  const priv = b(s, "private");
  const eph = b(s, "ephemeral");
  return typeof s.psk === "string"
    ? Handshake.pairingWithEphemeralForTests(initiator, priv, b(s, "psk"), eph)
    : Handshake.sessionWithEphemeralForTests(initiator, priv, b(s, "remotePublic"), eph);
}

/** Replays handshake steps; returns both sides when every step passed. */
function replay(h: Json): [Handshake, Handshake] | undefined {
  const i = build(true, h.initiator as Json);
  const r = build(false, h.responder as Json);
  for (const step of list(h, "steps")) {
    const [w, rd] = step.writer === "initiator" ? [i, r] : [r, i];
    if (typeof step.writeError === "string") {
      expect(code(() => w.writeMessage())).toBe(step.writeError);
      return undefined;
    }
    const m = w.writeMessage();
    expect(hex(m)).toBe(str(step, "message"));
    if (typeof step.flip === "number") m[step.flip] = (m[step.flip] ?? 0) ^ 1;
    if (typeof step.readError === "string") {
      expect(code(() => rd.readMessage(m))).toBe(step.readError);
      expect(code(() => rd.readMessage(m))).toBe("bad-state");
      return undefined;
    }
    rd.readMessage(m);
  }
  return [i, r];
}

function channels(name: string): [SecureChannel, SecureChannel] {
  const h = list(load("noise.json"), "handshakes").find((x) => x.name === name);
  if (!h) throw new Error(name);
  const sides = replay(h);
  if (!sides) throw new Error(`${name} did not finish`);
  return [sides[0].intoSecure(), sides[1].intoSecure()];
}

describe("noise", () => {
  const v = load("noise.json");

  it("handshakes finish with the pinned messages and hash", () => {
    for (const h of list(v, "handshakes")) {
      const sides = replay(h);
      expect(sides, str(h, "name")).toBeDefined();
      const [i, r] = sides!;
      expect(i.isFinished && r.isFinished).toBe(true);
      expect(hex(i.handshakeHash!)).toBe(str(h, "handshakeHash"));
      const [ci, cr] = [i.intoSecure(), r.intoSecure()];
      expect(code(() => i.intoSecure())).toBe("bad-state");
      expect(hex(ci.remoteStatic)).toBe(str(h, "initiatorRemoteStatic"));
      expect(hex(cr.remoteStatic)).toBe(str(h, "responderRemoteStatic"));
      expect(hex(cr.handshakeHash)).toBe(str(h, "handshakeHash"));
      expect([ci.isInitiator, cr.isInitiator]).toEqual([true, false]);
    }
  });

  it("failures fail at the pinned step", () => {
    for (const h of list(v, "failures")) expect(replay(h), str(h, "name")).toBeUndefined();
    for (const c of list(v, "badSetup")) {
      const local = b(c, "localPrivate");
      const got =
        typeof c.psk === "string"
          ? code(() => Handshake.pairing(true, local, b(c, "psk")))
          : code(() => Handshake.session(true, local, b(c, "remotePublic")));
      expect(got).toBe(str(c, "error"));
    }
  });

  it("works with fresh ephemerals", () => {
    const d = load("derive.json");
    const [alice, bob] = ["alice", "bob"].map((l) => list(d, "keys").find((k) => k.label === l)!);
    const i = Handshake.session(true, b(alice!, "private"), b(bob!, "public"));
    const r = Handshake.session(false, b(bob!, "private"), b(alice!, "public"));
    r.readMessage(i.writeMessage());
    i.readMessage(r.writeMessage());
    const [ci, cr] = [i.intoSecure(), r.intoSecure()];
    expect(new TextDecoder().decode(cr.open(ci.seal(new TextEncoder().encode("hi"))))).toBe("hi");
  });
});

describe("frames", () => {
  const v = load("frames.json");

  it("seal gives the pinned frames", () => {
    for (const c of list(v, "seal")) {
      const [i, r] = channels(str(c, "handshake"));
      const ch = c.from === "initiator" ? i : r;
      for (let n = 0; n < (c.counter as number); n++) ch.seal(new Uint8Array());
      expect(hex(ch.seal(b(c, "plaintext")))).toBe(str(c, "frame"));
    }
    for (const c of list(v, "sealLimits")) {
      const [i] = channels("session");
      const pt = new Uint8Array(c.plaintextZeros as number);
      if (typeof c.error === "string") expect(code(() => i.seal(pt))).toBe(c.error);
      else expect(i.seal(pt)).toHaveLength(c.frameLen as number);
    }
  });

  it("open follows the pinned scenarios", () => {
    for (const sc of list(v, "open")) {
      const [i, r] = channels(str(sc, "handshake"));
      const ch = sc.receiver === "initiator" ? i : r;
      for (const step of list(sc, "steps")) {
        const frame =
          typeof step.zeros === "number" ? new Uint8Array(step.zeros) : b(step, "frame");
        if (typeof step.error === "string") {
          expect(
            code(() => ch.open(frame)),
            str(sc, "name"),
          ).toBe(step.error);
        } else {
          expect(hex(ch.open(frame)), str(sc, "name")).toBe(str(step, "plaintext"));
        }
      }
    }
  });
});
