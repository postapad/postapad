// Client of the Postapad sidecar protocol: typed calls over an injected transport and a `StorageBackend`
// on top. Pure TypeScript; the Node stdio transport used in tests lives in `test/`.
export * from "./protocol";
export * from "./errors";
export { encodeBase64, decodeBase64 } from "./base64";
export {
  SidecarLink,
  type CancelSignal,
  type LinkOptions,
  type LinkState,
  type RequestOptions,
  type VaultStatus,
} from "./link";
export {
  SidecarBackend,
  type CancellableOptions,
  type LedgerMemo,
  type LedgerMemory,
  type SidecarBackendOptions,
} from "./backend";
export { CallGate, isBusy, isWriteMethod, type GateOptions } from "./gate";
