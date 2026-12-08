// Lazy chunk (imported only by loader.ts): the WebAssembly glue and the URL of its .wasm file, which the build emits
// as a hashed same-origin asset. Instantiating it needs 'wasm-unsafe-eval' in script-src (csp.ts).
import init, * as glue from "@postapad/crypto-wasm";
import wasmUrl from "@postapad/crypto-wasm/postapad_crypto_bg.wasm?url";

/** Fetches and instantiates the build once (the glue keeps the instance), then hands back its exports. */
export async function initGlue(): Promise<typeof glue> {
  await init({ module_or_path: wasmUrl });
  return glue;
}
