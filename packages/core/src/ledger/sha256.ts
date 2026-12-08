// SHA-256 helper for the history ledger (docs/LEDGER.md 3.4). The digest itself is the synchronous one in
// `content/sha256.ts`, so a storage backend can append ledger lines inside the transaction that stores the
// revision (an IndexedDB transaction ends when its code awaits anything but its own requests, so an async
// Web Crypto digest cannot be used there).
import { sha256, toHex, utf8Bytes } from "../content/sha256";

/** SHA-256 as 64 lowercase hex digits; a string is hashed as its UTF-8 bytes. */
export function sha256Hex(data: Uint8Array | string): string {
  return toHex(sha256(typeof data === "string" ? utf8Bytes(data) : data));
}
