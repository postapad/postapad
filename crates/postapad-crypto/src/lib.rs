//! Device pairing and session encryption for Postapad (see `docs/CRYPTO.md`).
//!
//! - [`pake`]: SPAKE2 over a short code or an invite secret, giving both devices the same key.
//! - [`noise`]: Noise handshakes, `XXpsk3` for pairing (the PAKE key as pre-shared key) and `KK`
//!   between paired devices.
//! - [`frame`]: encrypted frames after a handshake, with explicit counters and a replay window, so
//!   frames survive loss, reordering and a change of link.
//! - [`derive`]: short-code and invite passwords, the pair key, daily room names, fingerprints.
//! - [`keys`]: X25519 device keys.
//!
//! The same code is built to WebAssembly (`wasm` module, `packages/crypto-wasm`); the TypeScript
//! side never reimplements any of it. Every failure is a [`CryptoError`] with a stable code that
//! the language-neutral vectors in `fixtures/crypto/` pin down.
#![forbid(unsafe_code)]

pub mod derive;
mod error;
pub mod frame;
pub mod keys;
pub mod noise;
pub mod pake;
mod rng;
#[cfg(target_arch = "wasm32")]
mod wasm;

pub use error::CryptoError;
pub use frame::SecureChannel;
pub use noise::Handshake;
pub use pake::Pake;
