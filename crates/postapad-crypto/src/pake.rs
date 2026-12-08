//! SPAKE2 (symmetric, Ed25519 group; the `spake2` crate, compatible with python-spake2 and
//! magic-wormhole, not with the RFC 9382 encoding). Both devices run the same code with the same
//! password ([`crate::derive::code_password`] or [`crate::derive::invite_password`]) and get the
//! same 32-byte key only when the passwords match. A wrong password is not detected here: the keys
//! simply differ, and the Noise handshake that uses the key as pre-shared key fails. An attacker
//! gets one guess per run.

use spake2::{Ed25519Group, Identity, Password, Spake2};

use crate::CryptoError;
use crate::rng::{SeedRng, os_seed};

/// Length of a PAKE message (side byte `S` and a compressed Edwards point).
pub const PAKE_MESSAGE_LEN: usize = 33;
/// Length of the PAKE key.
pub const PAKE_KEY_LEN: usize = 32;
/// The symmetric SPAKE2 identity both sides use.
pub const PAKE_IDENTITY: &[u8] = b"postapad-pake-v1";

/// One side of a SPAKE2 run. Send [`Pake::message`] to the peer, then [`Pake::finish`] with the
/// peer's message. Never reuse a run: start a new one for every attempt.
pub struct Pake {
    state: Spake2<Ed25519Group>,
    message: Vec<u8>,
}

impl Pake {
    /// Starts a run with fresh randomness.
    ///
    /// # Errors
    /// [`CryptoError::BadInput`] for an empty password, [`CryptoError::Random`] when the
    /// generator fails.
    pub fn start(password: &[u8]) -> Result<Pake, CryptoError> {
        Pake::start_with_seed(password, &os_seed()?)
    }

    /// Starts a run whose secret scalar comes from `seed` (32 bytes). Only for test vectors: a
    /// repeated seed with the same password repeats the run.
    ///
    /// # Errors
    /// [`CryptoError::BadInput`] for an empty password or a seed that is not 32 bytes.
    pub fn start_with_seed(password: &[u8], seed: &[u8]) -> Result<Pake, CryptoError> {
        if password.is_empty() {
            return Err(CryptoError::BadInput);
        }
        let seed: [u8; 32] = seed.try_into().map_err(|_| CryptoError::BadInput)?;
        let (state, message) = Spake2::<Ed25519Group>::start_symmetric_with_rng(
            &Password::new(password),
            &Identity::new(PAKE_IDENTITY),
            SeedRng::new(seed),
        );
        Ok(Pake { state, message })
    }

    /// The message to send to the peer.
    #[must_use]
    pub fn message(&self) -> &[u8] {
        &self.message
    }

    /// Finishes with the peer's message and returns the 32-byte key.
    ///
    /// # Errors
    /// [`CryptoError::PakeFailed`] when `inbound` is malformed (length, side byte, not a curve
    /// point) or is our own message reflected back.
    pub fn finish(self, inbound: &[u8]) -> Result<[u8; PAKE_KEY_LEN], CryptoError> {
        if inbound.len() != PAKE_MESSAGE_LEN || inbound == self.message.as_slice() {
            return Err(CryptoError::PakeFailed);
        }
        let key = self
            .state
            .finish(inbound)
            .map_err(|_| CryptoError::PakeFailed)?;
        key.as_slice()
            .try_into()
            .map_err(|_| CryptoError::PakeFailed)
    }
}
