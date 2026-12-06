// Web-layer types of the desktop contract, defined here until the shared contract in @postapad/core gains them.
// replaced by core types at integration: import these names from "@postapad/core" and delete this file.

export type WebLayerError =
  | "offline"
  | "timeout"
  | "http"
  | "too-large"
  | "bad-signature"
  | "bad-manifest"
  | "hash-mismatch"
  | "disk"
  | "feed-refused";

export interface WebLayerNote {
  readonly version: string;
  readonly en: string;
  readonly ko: string;
}

export interface WebLayerRunning {
  /** null = the layer embedded in the installer. */
  readonly id: string | null;
  readonly version: string;
  readonly source: "embedded" | "downloaded";
}

export type WebLayerState = {
  readonly running: WebLayerRunning;
  readonly rolledBack?: { readonly from: string; readonly to: string };
} & (
  | { readonly state: "idle" | "disabled" | "checking" | "none" }
  | {
      readonly state: "available";
      readonly version: string;
      readonly built: string;
      readonly commit: string;
      /** Only versions after the running one. */
      readonly notes: readonly WebLayerNote[];
      readonly downloadBytes: number;
      readonly downloadFiles: number;
      readonly totalBytes: number;
    }
  | { readonly state: "needs-shell"; readonly version: string; readonly minShell: number }
  | {
      readonly state: "downloading";
      readonly version: string;
      readonly doneBytes: number;
      readonly totalBytes: number;
    }
  | { readonly state: "ready"; readonly version: string }
  | { readonly state: "applying"; readonly version: string; readonly waiting: number }
  | { readonly state: "error"; readonly code: WebLayerError }
);
