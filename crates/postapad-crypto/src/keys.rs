//! X25519 device keys (raw 32-byte private and public keys, as Noise uses them).

use snow::params::DHChoice;
use snow::resolvers::{CryptoResolver, DefaultResolver};
use snow::types::Dh;

use crate::CryptoError;
use crate::rng::os_seed;

/// Length of private keys, public keys and shared secrets.
pub const KEY_LEN: usize = 32;

fn curve() -> Box<dyn Dh> {
    DefaultResolver
        .resolve_dh(&DHChoice::Curve25519)
        .expect("the default resolver always has Curve25519")
}

/// Reads a 32-byte key.
///
/// # Errors
/// [`CryptoError::BadInput`] when `bytes` is not 32 bytes long.
pub fn key32(bytes: &[u8]) -> Result<[u8; KEY_LEN], CryptoError> {
    bytes.try_into().map_err(|_| CryptoError::BadInput)
}

/// A new private key from the operating system's generator. X25519 clamps it when used, so any
/// 32 bytes are a valid private key.
///
/// # Errors
/// [`CryptoError::Random`] when the generator fails.
pub fn generate_private_key() -> Result<[u8; KEY_LEN], CryptoError> {
    os_seed()
}

/// The public key of `private`.
///
/// # Errors
/// [`CryptoError::BadInput`] when `private` is not 32 bytes long.
pub fn public_key(private: &[u8]) -> Result<[u8; KEY_LEN], CryptoError> {
    let private = key32(private)?;
    let mut dh = curve();
    dh.set(&private);
    key32(dh.pubkey())
}

/// X25519 of `private` and `public`.
///
/// # Errors
/// [`CryptoError::BadInput`] for a wrong length, [`CryptoError::WeakKey`] when `public` is a
/// low-order point (the result is all zero).
pub fn x25519(private: &[u8], public: &[u8]) -> Result<[u8; KEY_LEN], CryptoError> {
    let private = key32(private)?;
    let public = key32(public)?;
    let mut dh = curve();
    dh.set(&private);
    let mut out = [0u8; KEY_LEN];
    dh.dh(&public, &mut out).map_err(|_| CryptoError::WeakKey)?;
    // Constant time over the bytes; only the final verdict branches.
    if out.iter().fold(0u8, |acc, b| acc | b) == 0 {
        return Err(CryptoError::WeakKey);
    }
    Ok(out)
}
