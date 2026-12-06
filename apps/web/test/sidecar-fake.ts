// Re-exports of the sidecar client pieces the web tests need, with a small hello builder.
export {
  DEFAULT_LIMITS,
  SidecarBackend,
  SidecarLink,
  type HelloResult,
  type RequestFrame,
  type RpcTransport,
  type SidecarLimits,
} from "@postapad/sidecar-client";
import { DEFAULT_LIMITS, type HelloResult, type SidecarLimits } from "@postapad/sidecar-client";

export function makeHelloForTests(limits: Partial<SidecarLimits> = {}): HelloResult {
  return {
    sidecarApi: 1,
    version: "0.0.0",
    vault: { id: "01JFD3Q8ZK7W2N5V9XGMRT4B6C", name: "Test", readOnly: false },
    capabilities: {
      kind: "folder",
      persistent: true,
      folders: true,
      fileNames: true,
      blobs: true,
      externalChanges: true,
      vaultFiles: true,
      revisions: true,
      textSearch: false,
      foreignFiles: true,
    },
    limits: { ...DEFAULT_LIMITS, ...limits },
  };
}
