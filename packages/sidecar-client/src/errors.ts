import { STORAGE_ERROR_CODES, StorageError, type StorageErrorCode } from "@postapad/core";
import type { ErrorDetail, WireError, WireErrorCode } from "./protocol";

/** A `StorageError` that also remembers the wire code and detail it came from. */
export class SidecarStorageError extends StorageError {
  readonly wireCode: WireErrorCode;
  readonly detail: ErrorDetail | undefined;

  constructor(
    code: StorageErrorCode,
    message: string,
    wireCode: WireErrorCode,
    detail?: ErrorDetail,
    currentRev?: string | null,
  ) {
    super(code, message, currentRev);
    this.wireCode = wireCode;
    this.detail = detail;
  }
}

const STORAGE_CODES: readonly string[] = STORAGE_ERROR_CODES;

/** Maps a wire error to the `StorageError` code the client throws (protocol section 8). */
export function storageCodeOf(code: WireErrorCode): StorageErrorCode {
  if (STORAGE_CODES.includes(code)) return code as StorageErrorCode;
  switch (code) {
    case "bad-frame":
    case "bad-params":
    case "too-large":
      return "invalid-input";
    case "unknown-method":
      return "unsupported";
    default:
      return "unavailable";
  }
}

export function toStorageError(error: WireError): SidecarStorageError {
  return new SidecarStorageError(
    storageCodeOf(error.code),
    error.message,
    error.code,
    error.detail,
    error.currentRev,
  );
}

/** Local failure (not sent to the sidecar). */
export function localError(
  code: StorageErrorCode,
  message: string,
  detail?: ErrorDetail,
): SidecarStorageError {
  return new SidecarStorageError(code, message, code, detail);
}

/** The mutation may or may not have reached the disk: resolve it by reading, never by blind retry. */
export function isOutcomeUnknown(error: unknown): boolean {
  return error instanceof SidecarStorageError && error.detail === "outcome-unknown";
}

/** The request was cancelled with `$cancel` before it finished. */
export function isCancelled(error: unknown): boolean {
  return error instanceof SidecarStorageError && error.wireCode === "cancelled";
}
