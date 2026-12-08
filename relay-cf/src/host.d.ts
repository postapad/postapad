// Types of the wasm-bindgen output in ../pkg (written by build/build.sh). Declared here so the shim
// type-checks without the generated files.
declare module "*/postapad_relay_cf.js" {
  export class RelayHost {
    constructor(config_json: string, token_hashes: string, snapshot?: string | null);
    free(): void;
    snapshot(): string;
    rebase(now: number): void;
    seen_mark(conn: number): number;
    restore_seen(now: number, conn: number, opened: number, mark: number): void;
    conns(): Float64Array;
    deadline(): number;
    open(now: number, ip: string): number;
    text(now: number, conn: number, text: string): number;
    binary(now: number, conn: number, bytes: Uint8Array): number;
    closed(now: number, conn: number): number;
    tick(now: number): number;
    out_len(): number;
    out_kind(i: number): number;
    out_conn(i: number): number;
    out_text(i: number): string;
    out_bytes(i: number): Uint8Array;
    out_code(i: number): number;
  }
  export function initSync(module: { module: WebAssembly.Module }): unknown;
}

declare module "*/postapad_relay_cf_bg.wasm" {
  const module: WebAssembly.Module;
  export default module;
}
