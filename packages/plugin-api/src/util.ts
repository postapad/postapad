// Small pure helpers shared by the validators. No DOM, Node or Electron APIs.

export type JsonValue =
  null | boolean | number | string | JsonValue[] | { [key: string]: JsonValue };

export function isPlainObject(value: unknown): value is Record<string, unknown> {
  if (typeof value !== "object" || value === null || Array.isArray(value)) return false;
  const proto = Object.getPrototypeOf(value) as unknown;
  return proto === Object.prototype || proto === null;
}

/** Number of UTF-8 bytes of a string (lone surrogates count as the 3-byte replacement character). */
export function utf8Length(text: string): number {
  let n = 0;
  for (let i = 0; i < text.length; i++) {
    const c = text.charCodeAt(i);
    if (c < 0x80) n += 1;
    else if (c < 0x800) n += 2;
    else if (c >= 0xd800 && c <= 0xdbff && i + 1 < text.length) {
      const d = text.charCodeAt(i + 1);
      if (d >= 0xdc00 && d <= 0xdfff) {
        n += 4;
        i++;
      } else n += 3;
    } else n += 3;
  }
  return n;
}

/** True when the string contains a C0/C1 control character or DEL. */
export function hasControlChars(text: string): boolean {
  // eslint-disable-next-line no-control-regex -- finding control characters is the point
  return /[\u0000-\u001f\u007f-\u009f]/.test(text);
}

const MAX_JSON_DEPTH = 64;

/**
 * True when `value` is plain JSON data (null, boolean, finite number, string, array, plain object)
 * with at most 64 levels of nesting. Rejects cycles, `undefined`, functions, class instances and binary.
 */
export function isJsonValue(value: unknown, depth = 0): value is JsonValue {
  if (depth > MAX_JSON_DEPTH) return false;
  if (value === null || typeof value === "boolean" || typeof value === "string") return true;
  if (typeof value === "number") return Number.isFinite(value);
  if (Array.isArray(value)) return value.every((v) => isJsonValue(v, depth + 1));
  if (isPlainObject(value)) {
    return Object.values(value).every((v) => isJsonValue(v, depth + 1));
  }
  return false;
}

function isBinary(value: unknown): value is ArrayBuffer | ArrayBufferView {
  return value instanceof ArrayBuffer || ArrayBuffer.isView(value);
}

/**
 * Upper estimate of the bytes a structured-clone message occupies: UTF-8 length of strings and keys,
 * byte length of binary data, 8 bytes per other leaf. Returns Infinity past `limit` (stops early),
 * on a cycle, or on nesting deeper than 64 levels.
 */
export function estimateSize(value: unknown, limit = Number.MAX_SAFE_INTEGER): number {
  let total = 0;
  const seen = new Set<object>();
  const walk = (v: unknown, depth: number): boolean => {
    if (depth > MAX_JSON_DEPTH) return false;
    if (typeof v === "string") total += utf8Length(v) + 2;
    else if (isBinary(v)) total += v.byteLength + 8;
    else if (typeof v === "object" && v !== null) {
      if (seen.has(v)) return false;
      seen.add(v);
      if (Array.isArray(v)) {
        total += 2;
        for (const item of v) if (!walk(item, depth + 1)) return false;
      } else {
        total += 2;
        for (const [k, item] of Object.entries(v)) {
          total += utf8Length(k) + 3;
          if (!walk(item, depth + 1)) return false;
        }
      }
      seen.delete(v);
    } else total += 8;
    return total <= limit;
  };
  return walk(value, 0) ? total : Number.POSITIVE_INFINITY;
}

const B64 = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/";

/** Standard base64 with padding. */
export function toBase64(bytes: Uint8Array): string {
  let out = "";
  for (let i = 0; i < bytes.length; i += 3) {
    const a = bytes[i]!;
    const b = i + 1 < bytes.length ? bytes[i + 1]! : 0;
    const c = i + 2 < bytes.length ? bytes[i + 2]! : 0;
    const n = (a << 16) | (b << 8) | c;
    out += B64[(n >> 18) & 63]! + B64[(n >> 12) & 63]!;
    out += i + 1 < bytes.length ? B64[(n >> 6) & 63]! : "=";
    out += i + 2 < bytes.length ? B64[n & 63]! : "=";
  }
  return out;
}

/** ULID as written in note ids (Crockford base32, 26 characters), compared case-insensitively. */
export function isNoteId(value: unknown): value is string {
  return typeof value === "string" && /^[0-9A-HJKMNP-TV-Z]{26}$/i.test(value);
}

function isLeap(year: number): boolean {
  return (year % 4 === 0 && year % 100 !== 0) || year % 400 === 0;
}

function realDate(y: number, m: number, d: number): boolean {
  if (m < 1 || m > 12 || d < 1) return false;
  const days = [31, isLeap(y) ? 29 : 28, 31, 30, 31, 30, 31, 31, 30, 31, 30, 31][m - 1]!;
  return d <= days;
}

/** A `start` / `due` value: `YYYY-MM-DD` or an RFC 3339 date-time with seconds and an offset. */
export function isNoteDate(value: unknown): value is string {
  if (typeof value !== "string") return false;
  const date = /^(\d{4})-(\d{2})-(\d{2})$/.exec(value);
  if (date) return realDate(Number(date[1]), Number(date[2]), Number(date[3]));
  const dt =
    /^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2}):(\d{2})(\.\d+)?(Z|[+-](\d{2}):(\d{2}))$/.exec(value);
  if (!dt) return false;
  if (!realDate(Number(dt[1]), Number(dt[2]), Number(dt[3]))) return false;
  if (Number(dt[4]) > 23 || Number(dt[5]) > 59 || Number(dt[6]) > 60) return false;
  if (dt[8] !== "Z" && (Number(dt[9]) > 23 || Number(dt[10]) > 59)) return false;
  return true;
}
