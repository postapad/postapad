# Postapad device crypto

Version 1. How two Postapad devices pair and then talk end to end encrypted, whatever carries their bytes (a relay's signal messages, the relay forwarder, a WebRTC data channel). The relay protocol itself is in [PROTOCOL.md](PROTOCOL.md); this document covers layer L1 ("secure") of its transport layers and the derivations around it.

Sources of truth:

| What | Where |
| --- | --- |
| The only implementation | Rust crate `crates/postapad-crypto` |
| Web build | `packages/crypto-wasm/wasm/`: the crate built to WebAssembly with wasm-bindgen, committed, rebuilt and byte-compared in CI (`scripts/crypto-wasm-build.sh --check`) |
| Vectors | `fixtures/crypto/` (see `fixtures/README.md`), run by the Rust tests and by the TypeScript tests against the WebAssembly build |

TypeScript never reimplements any of this; it calls the WebAssembly build. Web Crypto is used only for wrapping keys at rest and for hashing unrelated to this document.

## 1. Primitives

| Need | Choice |
| --- | --- |
| Short-code key exchange | SPAKE2, symmetric mode, Ed25519 group (`spake2` crate, the python-spake2 / magic-wormhole encoding; not the RFC 9382 encoding, so the RFC vectors do not apply) |
| Handshakes | Noise via `snow`: `Noise_XXpsk3_25519_ChaChaPoly_BLAKE2s` (pairing), `Noise_KK_25519_ChaChaPoly_BLAKE2s` (paired devices) |
| Frames | ChaCha20-Poly1305 with the Noise transport keys and an explicit 64-bit counter as nonce |
| Derivations | HKDF-SHA256, HMAC-SHA256, SHA-256 |
| Device keys | X25519, raw 32-byte keys; a separate X25519 key for encrypted files (never the same key as the Noise key) |
| Randomness | the operating system (`crypto.getRandomValues` in browsers) |

## 2. Errors

Every failure has a stable code; the WebAssembly build throws an `Error` whose `message` is exactly the code. Errors never contain keys or frame content.

| Code | Meaning |
| --- | --- |
| `bad-input` | Wrong key, seed or secret length; malformed code, nameplate or day |
| `weak-key` | A public key is a low-order point (X25519 result all zero) |
| `pake-failed` | The peer's PAKE message is malformed or our own message reflected back |
| `bad-state` | Out-of-order use: writing on the peer's turn, using a finished, used or failed object |
| `handshake-failed` | A handshake message does not authenticate (wrong code, wrong device, tampering), is malformed or has a payload |
| `bad-frame` | A frame is shorter than 24 bytes or uses the reserved counter `2^64 - 1` |
| `too-large` | Plaintext over 65,512 bytes or frame over 65,536 bytes |
| `replay` | A frame with this counter was already opened |
| `stale` | A frame's counter is 1024 or more behind the highest opened counter |
| `decrypt` | A frame does not authenticate (wrong key, wrong direction, tampering) |
| `exhausted` | The send counter is used up (start a new handshake) |
| `random` | The random number generator failed |

## 3. Derivations

All strings are UTF-8, `‖` is concatenation, hex is lower case.

- **Short code.** The relay allocates a nameplate `N` (`1`-`9999`, no leading zero); the device shows `N-DDDDDD` with six random digits. PAKE password: `"postapad-code-v1 " ‖ N ‖ "-" ‖ DDDDDD`. The digits never reach the relay.
- **QR invite.** A 16-byte random secret instead of the digits. Password: `"postapad-invite-v1 " ‖ N ‖ "-" ‖ hex(secret)`.
- **Pre-shared key** for pairing: `HKDF-SHA256(salt = none, ikm = SPAKE2 key, info = "postapad psk v1")`, 32 bytes.
- **Pair key** of two paired devices: `HKDF-SHA256(salt = lower public key ‖ higher public key, ikm = X25519(own private key, other public key), info = "postapad pair v1")`, 32 bytes; "lower" is byte-wise order of the two Noise public keys. Both devices compute it from their pair record alone. Equal public keys are `bad-input`, a low-order key `weak-key`.
- **Daily room** of two paired devices: `"pair:" ‖ base64url-without-padding(HMAC-SHA256(key = pair key, "postapad room v1 " ‖ day))`, `day` = the UTC date `YYYY-MM-DD`. Devices try today's and yesterday's room around midnight UTC; they never compare clocks.
- **Fingerprint** of a Noise public key: `h = SHA-256("postapad-fp-v1" ‖ public key)`; six groups, group `i` = the big-endian 40-bit number `h[5i .. 5i+5]` modulo 100,000 as five digits, groups separated by one space (about 100 bits, for example `06977 46086 40796 56809 40547 36543`).

## 4. Pairing

1. Both devices join the nameplate room and run SPAKE2 with the same password and the identity `"postapad-pake-v1"`: each sends its 33-byte message in a `signal` and finishes with the other's. A wrong code is not detected here; the keys just differ. A malformed or reflected message is `pake-failed`. A run is never reused: a new attempt starts a new run and the relay closes the nameplate after one attempt, so an attacker gets one guess per code.
2. The devices run `Noise_XXpsk3_25519_ChaChaPoly_BLAKE2s` with the pre-shared key (section 3) at position 3, prologue `"postapad-noise-v1 pair"`, and their Noise static keys. Suggested roles: the device that typed the code is the initiator. Messages are 48, 96 and 64 bytes. A wrong code fails the third message at the responder (`handshake-failed`); the initiator learns it when the responder aborts or no frame arrives.
3. After the handshake, both sides exchange their device id, name and file-encryption public key as frames and store the pair record (the peer's Noise public key comes from the handshake).

## 5. Sessions between paired devices

`Noise_KK_25519_ChaChaPoly_BLAKE2s`, prologue `"postapad-noise-v1 session"`, both static keys from the pair record. Messages are 48 and 48 bytes. A device that expects another key fails the handshake. A new link or reconnection is always a new handshake and so new keys.

Rules for both handshakes:

- Handshake messages carry **no payload**; writing one is impossible through the API and reading one is `handshake-failed`. All data, including connection setup, goes in frames after the handshake.
- After any error the handshake object is dead (`bad-state`); start a new one.
- The peer's static key is authenticated only once the handshake is finished. A low-order static key is `weak-key`.
- The session version (1) is bound into the prologue; a new version changes the prologue.

## 6. Frames

```
offset 0   8 bytes   counter, big-endian (the AEAD nonce)
offset 8   n bytes   ChaCha20-Poly1305 ciphertext of the plaintext
offset 8+n 16 bytes  tag
```

- Each direction has its own key. The sender's counter starts at 0 and goes up by one per frame; the API never lets a caller choose it, so a nonce is never reused under a key.
- Plaintext at most 65,512 bytes, so a frame fits one relay forwarder payload (65,536 bytes).
- The receiver keeps a window over the 1024 counters below the highest one opened: a newer counter moves the window, one inside it is accepted once (`replay` the second time), one below it is `stale`. A frame that fails leaves the window unchanged, so a forged frame cannot block a real one.
- Frames may arrive in any order, twice or not at all; ordering, acknowledgement and retransmission belong to the session layer above (L2).

## 7. Notes for reviewers

- SPAKE2 here is the `spake2` crate (RustCrypto), not audited, in the magic-wormhole encoding.
- In `XXpsk3` the pre-shared key enters only with the third message, so an active attacker who guesses the code wrong still learns both devices' static public keys (not secret, but linkable). The key exchange gives nothing else away: one guess per code.
- Test-only entry points (`Pake.startWithSeedForTests`, `Handshake.*WithEphemeralForTests`) exist so the vectors can run against the shipped build; app code must not call them.

## 8. Keys and paired devices on a device

The app (web and desktop alike: the desktop window runs the same code) keeps:

| What | Where | Form |
| --- | --- | --- |
| This device's identity: device id (16 random bytes, 26 lower-case base32 letters), the Noise key pair, the separate file-encryption key pair, creation time | IndexedDB `postapad-secrets`, record `share:identity` | One record sealed with AES-GCM 256 under the device's non-extractable wrapping key (the same key and database as remembered AI keys). Never stored in plain form |
| Paired devices: device id, name, Noise public key, file-encryption public key, paired at, how (`code`, `qr-invite`, `qr-mutual`), last seen | IndexedDB `postapad-devices`, store `pairs` | Public keys only, in plain form |
| This device's name | IndexedDB `postapad-devices`, store `meta` | Plain |

- The identity is made on first use (the first pairing), never at start-up; two windows making it at once end with the same one. All keys come from the WebAssembly build (`generatePrivateKey`, `publicKey`).
- None of it is in settings, exports, sync, logs, debug information or URLs. It is shared by every profile on the device.
- An identity record that cannot be opened (the wrapping key was lost) is reported, not replaced; only the user's reset makes new keys, after which paired devices no longer recognise this one.
- A pair record is removed only by the user's "Remove device". There is no global revocation.
- Device names are cleaned on the way in: control and format characters (bidi controls among them) become spaces, spaces collapse, at most 64 characters stay.
- The WebAssembly build loads only when a sharing feature first needs it, from the app's own origin; compiling it needs `'wasm-unsafe-eval'` in the page's `script-src`. App code reaches it through `apps/web/src/share/crypto/loader.ts`, which leaves out the test-only entry points; a lint rule bans their names in app code.
