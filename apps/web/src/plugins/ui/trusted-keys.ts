// Key ids (the full SHA-256 of the raw ed25519 public key, 64 hex characters) of the Postapad plugin signing key. Packages signed by
// one of these show "Signed by Postapad" and may use the reserved first-party ids. Keep the previous id for one release when
// rotating. The public key is signing/plugin-signing.pub.pem in the plugins repository.
export const POSTAPAD_PLUGIN_KEY_IDS: readonly string[] = [
  "9e007e25ae0515897d6f4192e5d934bc9e56fbf716c516990805ed288556cd48",
];
