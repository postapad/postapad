import { describe, expect, it } from "vitest";
import { base45Encode } from "@postapad/core/share/qr";
import {
  decodeInvite,
  decodeKeyCard,
  encodeInvite,
  encodeKeyCard,
  formatCode,
  INVITE_PREFIX,
  KEY_CARD_PREFIX,
  parseCode,
  qrKind,
  randomDigits,
} from "./codes";

const id = "abcdefghijklmnopqrstuvwxyz".slice(0, 26);
const secret = Uint8Array.from({ length: 16 }, (_, i) => i * 7);

describe("short code", () => {
  it("formats and parses the shown form", () => {
    expect(formatCode("12", "345678")).toBe("12-345 678");
    expect(parseCode("12-345 678")).toEqual({ nameplate: "12", digits: "345678" });
  });

  it("accepts how people type it", () => {
    for (const text of ["12-345678", " 12 345 678 ", "12–345 678", "12‐345678", "1-000000"]) {
      expect(parseCode(text), text).not.toBeNull();
    }
    expect(parseCode("9999-123456")).toEqual({ nameplate: "9999", digits: "123456" });
  });

  it("rejects what is not a code", () => {
    for (const text of [
      "",
      "12-34567",
      "12-3456789",
      "012-345678",
      "0-345678",
      "12345678",
      "ab-345678",
      "12-345 67x",
    ])
      expect(parseCode(text), text).toBeNull();
  });

  it("draws every digit from the random bytes and skips the biased tail", () => {
    // 250..255 would favour small digits, so they are skipped.
    const bytes = [255, 251, 0, 1, 2, 3, 4, 5, 249, 6];
    let call = 0;
    const out = randomDigits(6, () => {
      call++;
      return Uint8Array.from(bytes);
    });
    expect(out).toBe("012345".slice(0, 6));
    expect(call).toBe(1);
    expect(randomDigits()).toMatch(/^\d{6}$/);
  });
});

describe("QR invite", () => {
  it("round-trips and is uppercase QR text", () => {
    const text = encodeInvite({ relay: "wss://relay.example.com/", nameplate: "42", secret });
    expect(text.startsWith(INVITE_PREFIX)).toBe(true);
    expect(text).toMatch(/^[0-9A-Z $%*+\-./:]+$/);
    const back = decodeInvite(text);
    expect(back).toEqual({ relay: "wss://relay.example.com/", nameplate: "42", secret });
    expect(qrKind(text)).toBe("invite");
  });

  const make = (o: Record<string, unknown>): string =>
    INVITE_PREFIX + base45Encode(new TextEncoder().encode(JSON.stringify(o)));
  const good = { v: 1, relay: "wss://relay.example.com/", nameplate: "7", secret: "00".repeat(16) };

  it("rejects bad shapes, other versions and relays the app would not contact", () => {
    expect(decodeInvite(make(good))).not.toBeNull();
    expect(decodeInvite(make({ ...good, v: 2 }))).toBeNull();
    expect(decodeInvite(make({ ...good, relay: "https://relay.example.com/" }))).toBeNull();
    expect(decodeInvite(make({ ...good, relay: "ws://evil.example.com/" }))).toBeNull();
    expect(decodeInvite(make({ ...good, relay: "wss://user:pw@relay.example.com/" }))).toBeNull();
    expect(decodeInvite(make({ ...good, nameplate: "0" }))).toBeNull();
    expect(decodeInvite(make({ ...good, nameplate: "10000" }))).toBeNull();
    expect(decodeInvite(make({ ...good, secret: "00".repeat(15) }))).toBeNull();
    expect(decodeInvite(make({ ...good, secret: "ZZ".repeat(16) }))).toBeNull();
    expect(decodeInvite("PPI1not base45 !")).toBeNull();
    expect(decodeInvite(INVITE_PREFIX + base45Encode(new TextEncoder().encode("[1]")))).toBeNull();
    expect(
      decodeInvite(
        "PPK1" + encodeInvite({ relay: "wss://r.example/", nameplate: "1", secret }).slice(4),
      ),
    ).toBeNull();
  });
});

describe("key card", () => {
  const card = {
    deviceId: id.replace(/[^a-z2-7]/g, "a"),
    name: "Phone",
    noisePublic: new Uint8Array(32).fill(5),
    agePublic: new Uint8Array(32).fill(6),
  };

  it("round-trips", () => {
    const text = encodeKeyCard(card);
    expect(text.startsWith(KEY_CARD_PREFIX)).toBe(true);
    expect(decodeKeyCard(text)).toEqual(card);
    expect(qrKind(text)).toBe("key-card");
    expect(qrKind("hello")).toBeNull();
  });

  it("cleans the name and rejects bad ids and keys", () => {
    const make = (o: Record<string, unknown>): string =>
      KEY_CARD_PREFIX + base45Encode(new TextEncoder().encode(JSON.stringify(o)));
    const good = {
      v: 1,
      deviceId: card.deviceId,
      name: " Phone\n2 ",
      noisePub: "05".repeat(32),
      agePub: "06".repeat(32),
    };
    expect(decodeKeyCard(make(good))?.name).toBe("Phone 2");
    expect(decodeKeyCard(make({ ...good, deviceId: "short" }))).toBeNull();
    expect(decodeKeyCard(make({ ...good, name: "  " }))).toBeNull();
    expect(decodeKeyCard(make({ ...good, noisePub: "05".repeat(31) }))).toBeNull();
    expect(decodeKeyCard(make({ ...good, agePub: "XX".repeat(32) }))).toBeNull();
    expect(decodeKeyCard(make({ ...good, v: 9 }))).toBeNull();
  });
});
