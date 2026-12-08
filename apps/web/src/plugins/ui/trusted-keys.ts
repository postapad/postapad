// Key ids (the full SHA-256 of the raw ed25519 public key, 64 hex characters) of the Postapad plugin signing key. Packages signed by
// one of these show "Signed by Postapad" and may use the reserved first-party ids. Empty until the project's plugin key
// is generated; add its id here (and keep the previous id for one release when rotating).
export const POSTAPAD_PLUGIN_KEY_IDS: readonly string[] = [];
