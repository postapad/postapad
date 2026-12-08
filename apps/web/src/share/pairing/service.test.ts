// The pairing flows over an in-memory relay and two simulated devices, with the real device crypto build.
import { describe, expect, it } from "vitest";
import { RelayRequestError } from "@postapad/protocol";
import { decodeKeyCard } from "./codes";
import { PairingError } from "./engine";
import {
  acceptKeyCard,
  enterCode,
  ownKeyCardText,
  replacePairedDevice,
  scanInvite,
  showCode,
  showInvite,
} from "./service";
import { memoryDevice, memoryRelay, testDeps } from "./test-support";

const hex = (b: Uint8Array): string => Buffer.from(b).toString("hex");

function twoDevices() {
  const relay = memoryRelay();
  const a = memoryDevice();
  const b = memoryDevice();
  return { relay, a, b, da: testDeps(a, relay), db: testDeps(b, relay) };
}

describe("pairing flows", () => {
  it("creates no identity until a flow starts", async () => {
    const { a } = twoDevices();
    expect(await a.identity.load()).toBeNull();
  });

  it("pairs with a short code and stores a record on both sides", async () => {
    const { relay, a, b, da, db } = twoDevices();
    await b.devices.setOwnName("Pocket phone");
    const shower = showCode(da, "wss://relay.example/");
    const shown = await shower.shown;
    expect(shown?.kind).toBe("code");
    const code = shown?.kind === "code" ? shown.code : "";
    expect(code).toMatch(/^\d{1,4}-\d{3} \d{3}$/);
    const typer = enterCode(db, "wss://relay.example/", code);
    expect(typer).not.toBeNull();
    const [ra, rb] = await Promise.all([shower.done, typer!.done]);
    const idA = await a.identity.load();
    const idB = await b.identity.load();
    expect(ra.deviceId).toBe(idB!.deviceId);
    expect(ra.name).toBe("Pocket phone");
    expect(ra.via).toBe("code");
    expect(hex(ra.noisePublic)).toBe(hex(idB!.noisePublic));
    expect(rb.deviceId).toBe(idA!.deviceId);
    expect((await a.devices.list()).map((r) => r.deviceId)).toEqual([idB!.deviceId]);
    expect((await b.devices.list()).map((r) => r.deviceId)).toEqual([idA!.deviceId]);
    // The shower tells the relay the code was used.
    expect(relay.closed).toHaveLength(1);
  });

  it("stores nothing on either side after a wrong code and closes the code", async () => {
    const { relay, a, b, da, db } = twoDevices();
    const shower = showCode(da, "wss://relay.example/");
    const shown = await shower.shown;
    const code = shown?.kind === "code" ? shown.code : "";
    const wrong = code.replace(/\d$/, (d) => String((Number(d) + 1) % 10));
    const typer = enterCode(db, "wss://relay.example/", wrong)!;
    const [x, y] = await Promise.allSettled([shower.done, typer.done]);
    expect(x.status).toBe("rejected");
    expect(y.status).toBe("rejected");
    expect(((x as PromiseRejectedResult).reason as PairingError).code).toBe("wrong-code");
    expect(await a.devices.list()).toEqual([]);
    expect(await b.devices.list()).toEqual([]);
    expect(relay.closed).toHaveLength(1);
  });

  it("an unknown code is reported as such, and a text that is no code starts nothing", async () => {
    const { db } = twoDevices();
    expect(enterCode(db, "wss://relay.example/", "nonsense")).toBeNull();
    const typer = enterCode(db, "wss://relay.example/", "77-123 456")!;
    await expect(typer.done).rejects.toBeInstanceOf(PairingError);
  });

  it("pairs with a QR invite", async () => {
    const { a, b, da, db } = twoDevices();
    const shower = showInvite(da, "wss://relay.example/");
    const shown = await shower.shown;
    expect(shown?.kind).toBe("invite");
    const text = shown?.kind === "invite" ? shown.invite : "";
    const scanner = scanInvite(db, text);
    expect(scanner).not.toBeNull();
    const [ra, rb] = await Promise.all([shower.done, scanner!.done]);
    expect(ra.via).toBe("qr-invite");
    expect(rb.via).toBe("qr-invite");
    expect((await a.devices.list()).length).toBe(1);
    expect((await b.devices.list()).length).toBe(1);
  });

  it("does not take a text that is not an invite", () => {
    const { db } = twoDevices();
    expect(scanInvite(db, "PPI1garbage")).toBeNull();
    expect(scanInvite(db, "hello")).toBeNull();
  });

  it("cancelling ends the attempt without a record", async () => {
    const { a, da } = twoDevices();
    const shower = showCode(da, "wss://relay.example/");
    await shower.shown;
    shower.cancel();
    await expect(shower.done).rejects.toMatchObject({ code: "cancelled" });
    expect(await a.devices.list()).toEqual([]);
  });

  it("swaps key cards face to face with no relay", async () => {
    const { a, b, da, db } = twoDevices();
    const textA = await ownKeyCardText(da);
    const textB = await ownKeyCardText(db);
    const cardA = decodeKeyCard(textA)!;
    const cardB = decodeKeyCard(textB)!;
    const ra = await acceptKeyCard(db, cardA);
    const rb = await acceptKeyCard(da, cardB);
    expect(ra.via).toBe("qr-mutual");
    expect((await a.devices.list())[0]!.deviceId).toBe(cardB.deviceId);
    expect((await b.devices.list())[0]!.deviceId).toBe(cardA.deviceId);
    expect(rb.deviceId).toBe(cardB.deviceId);
  });

  it("refuses a key card that claims a paired device's id with another key, and keeps the paired one", async () => {
    const { a, b, da, db } = twoDevices();
    const cardB = decodeKeyCard(await ownKeyCardText(db))!;
    await acceptKeyCard(da, cardB);
    const forged = { ...cardB, noisePublic: new Uint8Array(32).fill(9), name: "Forged" };
    const err = await acceptKeyCard(da, forged).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(PairingError);
    expect((err as PairingError).code).toBe("device-conflict");
    expect((err as PairingError).conflict?.existing.name).toBe(cardB.name);
    const list = await a.devices.list();
    expect(list).toHaveLength(1);
    expect(hex(list[0]!.noisePublic)).toBe(hex(cardB.noisePublic));
    expect(await b.devices.list()).toEqual([]);
    // The user's explicit choice replaces it.
    await replacePairedDevice(da, (err as PairingError).conflict!);
    expect((await a.devices.list())[0]!.name).toBe("Forged");
  });

  it("refuses its own key card", async () => {
    const { da } = twoDevices();
    const own = decodeKeyCard(await ownKeyCardText(da))!;
    await expect(acceptKeyCard(da, own)).rejects.toBeInstanceOf(PairingError);
  });
});

describe("relay refusals", () => {
  const refusing = (code: ConstructorParameters<typeof RelayRequestError>[0]) => {
    const { a, relay } = twoDevices();
    const deps = {
      ...testDeps(a, relay),
      connect: () => ({
        host: () => Promise.reject(new RelayRequestError(code, 5000)),
        join: () => Promise.reject(new RelayRequestError(code)),
        close: () => undefined,
      }),
    };
    return showCode(deps, "wss://relay.example/");
  };

  it.each([
    ["rate-limited", "relay-busy"],
    ["quota-exceeded", "relay-busy"],
    ["room-full", "relay-busy"],
    ["auth-required", "needs-token"],
    ["auth-failed", "needs-token"],
    ["unknown-room", "unknown-code"],
    ["closed", "unreachable"],
    ["bad-version", "refused"],
  ] as const)("a relay answering %s is reported as %s", async (relayCode, pairingCode) => {
    const attempt = refusing(relayCode);
    await expect(attempt.done).rejects.toMatchObject({ code: pairingCode });
  });

  it("an asynchronous connect is awaited before the relay is used", async () => {
    const { a, relay } = twoDevices();
    const deps = {
      ...testDeps(a, relay),
      connect: async () => {
        await Promise.resolve();
        return relay.transport();
      },
    };
    const shower = showCode(deps, "wss://relay.example/");
    expect((await shower.shown)?.kind).toBe("code");
    shower.cancel();
    await shower.done.catch(() => undefined);
  });
});
