// The texts two devices exchange to pair: the short code, the QR invite and the offline key card. All three are plain
// text with a fixed shape; everything read from a person or a camera is checked here before anything uses it.
import { base45Decode, base45Encode, fromHex, toHex } from "@postapad/core/share/qr";
import { parseRelayUrl } from "../../net/relay/origins";
import { DEVICE_ID_PATTERN } from "../identity";
import { normalizeDeviceName } from "../devices-store";

export const CODE_DIGIT_COUNT = 6;
export const INVITE_SECRET_BYTES = 16;
/** First four characters of a QR invite (a code shown by one device for the other to scan). */
export const INVITE_PREFIX = "PPI1";
/** First four characters of a key card (a device's public keys for the other device to scan). */
export const KEY_CARD_PREFIX = "PPK1";

const HEX_PUBLIC = /^[0-9a-f]{64}$/;
const NAMEPLATE = /^[1-9][0-9]{0,3}$/;

/** `count` decimal digits, each equally likely (values that would skew the draw are thrown away). */
export function randomDigits(
  count: number = CODE_DIGIT_COUNT,
  random: (n: number) => Uint8Array = (n) => crypto.getRandomValues(new Uint8Array(n)),
): string {
  let out = "";
  while (out.length < count) {
    for (const b of random(count * 2)) {
      if (b < 250 && out.length < count) out += String(b % 10);
    }
  }
  return out;
}

/** The short code as shown: `N-DDDDDD`, digits in two groups of three for reading aloud (`12-345 678`). */
export function formatCode(nameplate: string, digits: string): string {
  return `${nameplate}-${digits.slice(0, 3)} ${digits.slice(3)}`;
}

/** A typed code (`12-345678`, `12 345 678`, `12–345 678`) as its two parts, or null. */
export function parseCode(text: string): { nameplate: string; digits: string } | null {
  const m = /^\s*(\d{1,4})\s*[-‐-―\s]\s*(\d{3})\s*(\d{3})\s*$/.exec(text);
  if (!m || !NAMEPLATE.test(m[1]!)) return null;
  return { nameplate: m[1]!, digits: m[2]! + m[3]! };
}

export interface Invite {
  /** The relay to meet on. */
  relay: string;
  nameplate: string;
  secret: Uint8Array;
}

const utf8 = new TextEncoder();
const utf8d = new TextDecoder("utf-8", { fatal: true });

/** The QR text of an invite: `PPI1` and the Base45 of a small JSON object. */
export function encodeInvite(invite: Invite): string {
  const json = JSON.stringify({
    v: 1,
    relay: invite.relay,
    nameplate: invite.nameplate,
    secret: toHex(invite.secret),
  });
  return INVITE_PREFIX + base45Encode(utf8.encode(json));
}

function parseJson(text: string, prefix: string): Record<string, unknown> | null {
  if (!text.startsWith(prefix)) return null;
  try {
    const v: unknown = JSON.parse(utf8d.decode(base45Decode(text.slice(prefix.length).trim())));
    return v !== null && typeof v === "object" && !Array.isArray(v)
      ? (v as Record<string, unknown>)
      : null;
  } catch {
    return null;
  }
}

/** The invite in a scanned text, or null when it is not a well-formed invite with an allowed relay address. */
export function decodeInvite(text: string): Invite | null {
  const o = parseJson(text.trim(), INVITE_PREFIX);
  if (o?.v !== 1) return null;
  const { relay, nameplate, secret } = o;
  if (typeof relay !== "string" || !parseRelayUrl(relay)) return null;
  if (typeof nameplate !== "string" || !NAMEPLATE.test(nameplate)) return null;
  if (typeof secret !== "string" || !/^[0-9a-f]{32}$/.test(secret)) return null;
  return { relay, nameplate, secret: fromHex(secret) };
}

/** What a device shows for the other to scan when no relay is used. Public keys only. */
export interface KeyCard {
  deviceId: string;
  name: string;
  noisePublic: Uint8Array;
  agePublic: Uint8Array;
}

export function encodeKeyCard(card: KeyCard): string {
  const json = JSON.stringify({
    v: 1,
    deviceId: card.deviceId,
    name: card.name,
    noisePub: toHex(card.noisePublic),
    agePub: toHex(card.agePublic),
  });
  return KEY_CARD_PREFIX + base45Encode(utf8.encode(json));
}

/** The key card in a scanned text, or null when anything about it is off. */
export function decodeKeyCard(text: string): KeyCard | null {
  const o = parseJson(text.trim(), KEY_CARD_PREFIX);
  if (o?.v !== 1) return null;
  const { deviceId, name, noisePub, agePub } = o;
  if (typeof deviceId !== "string" || !DEVICE_ID_PATTERN.test(deviceId)) return null;
  if (typeof name !== "string") return null;
  const cleanName = normalizeDeviceName(name);
  if (cleanName === null) return null;
  if (typeof noisePub !== "string" || !HEX_PUBLIC.test(noisePub)) return null;
  if (typeof agePub !== "string" || !HEX_PUBLIC.test(agePub)) return null;
  return {
    deviceId,
    name: cleanName,
    noisePublic: fromHex(noisePub),
    agePublic: fromHex(agePub),
  };
}

/** Text a person or a camera produced is one of the pairing QR kinds. */
export function qrKind(text: string): "invite" | "key-card" | null {
  const t = text.trim();
  return t.startsWith(INVITE_PREFIX) ? "invite" : t.startsWith(KEY_CARD_PREFIX) ? "key-card" : null;
}
