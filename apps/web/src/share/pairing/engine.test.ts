// The pairing handshake against the real device crypto build and in-memory channels.
import { beforeAll, describe, expect, it } from "vitest";
import { PairingError, runPairing, type PairingLocal } from "./engine";
import { memoryPipe, testCrypto } from "./test-support";

const hex = (b: Uint8Array): string => Buffer.from(b).toString("hex");

function device(letter: string, name: string): PairingLocal {
  const c = testCrypto();
  const noisePrivate = c.generatePrivateKey();
  return {
    deviceId: letter.repeat(26),
    name,
    noisePrivate,
    noisePublic: c.publicKey(noisePrivate),
    agePublic: c.publicKey(c.generatePrivateKey()),
  };
}

beforeAll(() => void testCrypto());

describe("pairing handshake", () => {
  it("pairs two devices that know the same code and each learns the other's keys", async () => {
    const c = testCrypto();
    const a = device("a", "Laptop");
    const b = device("b", "Phone");
    const pipe = memoryPipe();
    const password = c.codePassword("12", "345678");
    const [pa, pb] = await Promise.all([
      runPairing({ initiator: false, password, crypto: c, local: a, channel: pipe.a }),
      runPairing({ initiator: true, password, crypto: c, local: b, channel: pipe.b }),
    ]);
    expect(pa.deviceId).toBe(b.deviceId);
    expect(pa.name).toBe("Phone");
    expect(hex(pa.noisePublic)).toBe(hex(b.noisePublic));
    expect(hex(pa.agePublic)).toBe(hex(b.agePublic));
    expect(pb.deviceId).toBe(a.deviceId);
    expect(hex(pb.noisePublic)).toBe(hex(a.noisePublic));
  });

  it("starts when the relay reports the other device after the run began", async () => {
    const c = testCrypto();
    const pipe = memoryPipe({ present: false });
    const password = c.invitePassword("7", new Uint8Array(16).fill(1));
    const run = Promise.all([
      runPairing({
        initiator: false,
        password,
        crypto: c,
        local: device("a", "A"),
        channel: pipe.a,
      }),
      runPairing({
        initiator: true,
        password,
        crypto: c,
        local: device("b", "B"),
        channel: pipe.b,
      }),
    ]);
    pipe.arrive("a");
    pipe.arrive("b");
    const [pa, pb] = await run;
    expect(pa.name).toBe("B");
    expect(pb.name).toBe("A");
  });

  it("fails both sides on a wrong code, and neither stores anything useful", async () => {
    const c = testCrypto();
    const pipe = memoryPipe();
    const results = await Promise.allSettled([
      runPairing({
        initiator: false,
        password: c.codePassword("12", "345678"),
        crypto: c,
        local: device("a", "A"),
        channel: pipe.a,
      }),
      runPairing({
        initiator: true,
        password: c.codePassword("12", "345679"),
        crypto: c,
        local: device("b", "B"),
        channel: pipe.b,
      }),
    ]);
    for (const r of results) {
      expect(r.status).toBe("rejected");
      expect((r as PromiseRejectedResult).reason).toBeInstanceOf(PairingError);
      expect(((r as PromiseRejectedResult).reason as PairingError).code).toBe("wrong-code");
    }
  });

  it("never sends the code or a name in the clear", async () => {
    const c = testCrypto();
    const pipe = memoryPipe();
    const password = c.codePassword("12", "345678");
    await Promise.all([
      runPairing({
        initiator: false,
        password,
        crypto: c,
        local: device("a", "Distinctive Name A"),
        channel: pipe.a,
      }),
      runPairing({
        initiator: true,
        password,
        crypto: c,
        local: device("b", "Distinctive Name B"),
        channel: pipe.b,
      }),
    ]);
    const all = Buffer.concat(pipe.log.map((m) => Buffer.from(m.bytes))).toString("latin1");
    expect(all).not.toContain("Distinctive");
    expect(all).not.toContain("345678");
  });

  it("fails when the other device leaves", async () => {
    const c = testCrypto();
    const pipe = memoryPipe({ filter: () => false }); // nothing gets through
    const p = runPairing({
      initiator: true,
      password: c.codePassword("1", "000000"),
      crypto: c,
      local: device("a", "A"),
      channel: pipe.a,
    });
    pipe.leave("a");
    await expect(p).rejects.toMatchObject({ code: "peer-left" });
  });

  it("times out", async () => {
    const c = testCrypto();
    const pipe = memoryPipe({ present: false });
    await expect(
      runPairing({
        initiator: false,
        password: c.codePassword("1", "000000"),
        crypto: c,
        local: device("a", "A"),
        channel: pipe.a,
        timeoutMs: 10,
      }),
    ).rejects.toMatchObject({ code: "timeout" });
  });

  it("can be cancelled, also before it starts", async () => {
    const c = testCrypto();
    const pipe = memoryPipe({ present: false });
    const ctl = new AbortController();
    const p = runPairing({
      initiator: false,
      password: c.codePassword("1", "000000"),
      crypto: c,
      local: device("a", "A"),
      channel: pipe.a,
      signal: ctl.signal,
    });
    ctl.abort();
    await expect(p).rejects.toMatchObject({ code: "cancelled" });
    await expect(
      runPairing({
        initiator: false,
        password: c.codePassword("1", "000000"),
        crypto: c,
        local: device("a", "A"),
        channel: memoryPipe().a,
        signal: ctl.signal,
      }),
    ).rejects.toMatchObject({ code: "cancelled" });
  });

  it("rejects messages that do not belong", async () => {
    const c = testCrypto();
    const pipe = memoryPipe({ present: false });
    const p = runPairing({
      initiator: false,
      password: c.codePassword("1", "000000"),
      crypto: c,
      local: device("a", "A"),
      channel: pipe.a,
    });
    await pipe.b.send(Uint8Array.of(3, 1, 2, 3)); // data before any handshake
    await expect(p).rejects.toMatchObject({ code: "protocol" });
  });

  it("refuses to pair a device with itself", async () => {
    const c = testCrypto();
    const pipe = memoryPipe();
    const same = device("a", "Same");
    const password = c.codePassword("12", "345678");
    const r = await Promise.allSettled([
      runPairing({ initiator: false, password, crypto: c, local: same, channel: pipe.a }),
      runPairing({ initiator: true, password, crypto: c, local: same, channel: pipe.b }),
    ]);
    expect(r.map((x) => x.status)).toEqual(["rejected", "rejected"]);
  });
});
