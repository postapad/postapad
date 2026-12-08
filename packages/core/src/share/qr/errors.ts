export type QrErrorCode =
  "base45" | "frame" | "too-large" | "compression" | "payload-crc" | "argument";

/** Thrown for malformed input. Receivers that scan live camera data use `QrReceiver.add`, which does not throw. */
export class QrError extends Error {
  readonly code: QrErrorCode;
  constructor(code: QrErrorCode, message: string) {
    super(message);
    this.name = "QrError";
    this.code = code;
  }
}
