import { TRANSFER_ID_BYTES } from "@postapad/core/share/qr";

/** A fresh random transfer id (6 bytes from the platform's cryptographic generator). */
export function newTransferId(): Uint8Array {
  const id = new Uint8Array(TRANSFER_ID_BYTES);
  crypto.getRandomValues(id);
  return id;
}
