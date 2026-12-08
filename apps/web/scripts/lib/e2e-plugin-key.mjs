// TEST KEY, NOT SECRET, NEVER TRUSTED IN PRODUCTION. Browser-test builds (VITE_E2E=1) trust packages signed with this
// key so the bundled-plugin flow can be tested before the real Postapad plugin key exists. It is derived from a fixed
// phrase, so anyone can sign with it: production builds must not trust it (they refuse to build without the real key).
import { createHash, createPrivateKey, createPublicKey } from "node:crypto";

const SEED = createHash("sha256").update("postapad e2e plugin test key - not a secret").digest();
const PKCS8_PREFIX = Buffer.from("302e020100300506032b657004220420", "hex");

/** PKCS#8 PEM of the test private key (for `POSTAPAD_PLUGIN_KEY` when signing test packages in the plugins repo). */
export const e2ePluginKeyPem = () =>
  createPrivateKey({
    key: Buffer.concat([PKCS8_PREFIX, SEED]),
    format: "der",
    type: "pkcs8",
  }).export({
    type: "pkcs8",
    format: "pem",
  });

/** SHA-256 of the raw public key (64 hex): the id the app compares. */
export function e2ePluginKeyId() {
  const raw = createPublicKey(createPrivateKey(e2ePluginKeyPem()))
    .export({ type: "spki", format: "der" })
    .subarray(-32);
  return createHash("sha256").update(raw).digest("hex");
}

if (
  process.argv[1] &&
  import.meta.url.endsWith(process.argv[1].replaceAll("\\", "/").split("/").pop())
) {
  const cmd = process.argv[2];
  if (cmd === "pem") process.stdout.write(e2ePluginKeyPem());
  else console.log(e2ePluginKeyId());
}
