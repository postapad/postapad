//! Noise handshakes (the `snow` crate).
//!
//! - Pairing: `Noise_XXpsk3_25519_ChaChaPoly_BLAKE2s` with the PAKE-derived pre-shared key
//!   ([`crate::derive::pake_psk`]); both static keys travel inside the handshake.
//! - Session between paired devices: `Noise_KK_25519_ChaChaPoly_BLAKE2s` with both static keys
//!   known in advance.
//!
//! The prologue binds the session version and the purpose. Handshake messages carry no payload:
//! data (device names, connection setup) is sent only as frames after the handshake, so nothing
//! travels under keys that are not yet fully authenticated. After any error the handshake is
//! dead ([`CryptoError::BadState`] from then on); start a new one.

use snow::{Builder, HandshakeState};

use crate::CryptoError;
use crate::frame::SecureChannel;
use crate::keys::{KEY_LEN, key32, x25519};

/// Pattern used for pairing.
pub const PAIR_PATTERN: &str = "Noise_XXpsk3_25519_ChaChaPoly_BLAKE2s";
/// Pattern used between paired devices.
pub const SESSION_PATTERN: &str = "Noise_KK_25519_ChaChaPoly_BLAKE2s";
/// Version of the end-to-end session (handshakes and frames), bound into the prologue.
pub const SESSION_VERSION: u32 = 1;
/// Prologue of the pairing handshake.
pub const PAIR_PROLOGUE: &[u8] = b"postapad-noise-v1 pair";
/// Prologue of the session handshake.
pub const SESSION_PROLOGUE: &[u8] = b"postapad-noise-v1 session";
/// Length of the handshake hash.
pub const HANDSHAKE_HASH_LEN: usize = 32;

/// Largest handshake message snow writes (the Noise limit).
const MAX_NOISE_MESSAGE: usize = 65_535;

/// One side of a handshake in progress.
pub struct Handshake {
    state: Option<HandshakeState>,
    local_private: [u8; KEY_LEN],
}

struct Setup<'a> {
    pattern: &'a str,
    prologue: &'a [u8],
    initiator: bool,
    local_private: &'a [u8],
    remote_public: Option<&'a [u8]>,
    psk: Option<&'a [u8]>,
    ephemeral: Option<&'a [u8]>,
}

impl Handshake {
    /// A pairing handshake (`XXpsk3`) with `psk` from [`crate::derive::pake_psk`].
    ///
    /// # Errors
    /// [`CryptoError::BadInput`] when a key is not 32 bytes.
    pub fn pairing(
        initiator: bool,
        local_private: &[u8],
        psk: &[u8],
    ) -> Result<Handshake, CryptoError> {
        Handshake::build(&Setup {
            pattern: PAIR_PATTERN,
            prologue: PAIR_PROLOGUE,
            initiator,
            local_private,
            remote_public: None,
            psk: Some(psk),
            ephemeral: None,
        })
    }

    /// A session handshake (`KK`) with the paired device's public key.
    ///
    /// # Errors
    /// [`CryptoError::BadInput`] when a key is not 32 bytes, [`CryptoError::WeakKey`] when
    /// `remote_public` is a low-order point.
    pub fn session(
        initiator: bool,
        local_private: &[u8],
        remote_public: &[u8],
    ) -> Result<Handshake, CryptoError> {
        Handshake::build(&Setup {
            pattern: SESSION_PATTERN,
            prologue: SESSION_PROLOGUE,
            initiator,
            local_private,
            remote_public: Some(remote_public),
            psk: None,
            ephemeral: None,
        })
    }

    /// [`Handshake::pairing`] with a fixed ephemeral key. Only for test vectors: a repeated
    /// ephemeral key breaks the handshake's security.
    ///
    /// # Errors
    /// As [`Handshake::pairing`].
    pub fn pairing_with_ephemeral(
        initiator: bool,
        local_private: &[u8],
        psk: &[u8],
        ephemeral: &[u8],
    ) -> Result<Handshake, CryptoError> {
        Handshake::build(&Setup {
            pattern: PAIR_PATTERN,
            prologue: PAIR_PROLOGUE,
            initiator,
            local_private,
            remote_public: None,
            psk: Some(psk),
            ephemeral: Some(ephemeral),
        })
    }

    /// [`Handshake::session`] with a fixed ephemeral key. Only for test vectors.
    ///
    /// # Errors
    /// As [`Handshake::session`].
    pub fn session_with_ephemeral(
        initiator: bool,
        local_private: &[u8],
        remote_public: &[u8],
        ephemeral: &[u8],
    ) -> Result<Handshake, CryptoError> {
        Handshake::build(&Setup {
            pattern: SESSION_PATTERN,
            prologue: SESSION_PROLOGUE,
            initiator,
            local_private,
            remote_public: Some(remote_public),
            psk: None,
            ephemeral: Some(ephemeral),
        })
    }

    fn build(s: &Setup<'_>) -> Result<Handshake, CryptoError> {
        let local_private = key32(s.local_private)?;
        let remote = s.remote_public.map(key32).transpose()?;
        if let Some(remote) = &remote {
            x25519(&local_private, remote)?;
        }
        let psk = s.psk.map(key32).transpose()?;
        let ephemeral = s.ephemeral.map(key32).transpose()?;
        let params = s.pattern.parse().map_err(|_| CryptoError::BadInput)?;
        let mut b = Builder::new(params)
            .prologue(s.prologue)
            .and_then(|b| b.local_private_key(&local_private))
            .map_err(|_| CryptoError::BadInput)?;
        if let Some(remote) = &remote {
            b = b
                .remote_public_key(remote)
                .map_err(|_| CryptoError::BadInput)?;
        }
        if let Some(psk) = &psk {
            b = b.psk(3, psk).map_err(|_| CryptoError::BadInput)?;
        }
        if let Some(ephemeral) = &ephemeral {
            b = b.fixed_ephemeral_key_for_testing_only(ephemeral);
        }
        let state = if s.initiator {
            b.build_initiator()
        } else {
            b.build_responder()
        }
        .map_err(|_| CryptoError::BadInput)?;
        Ok(Handshake {
            state: Some(state),
            local_private,
        })
    }

    fn live(&mut self) -> Result<&mut HandshakeState, CryptoError> {
        self.state.as_mut().ok_or(CryptoError::BadState)
    }

    /// Writes our next handshake message (no payload).
    ///
    /// # Errors
    /// [`CryptoError::BadState`] when it is not our turn, the handshake is finished or dead.
    pub fn write_message(&mut self) -> Result<Vec<u8>, CryptoError> {
        let state = self.live()?;
        if state.is_handshake_finished() || !state.is_my_turn() {
            return Err(CryptoError::BadState);
        }
        let mut buf = vec![0u8; MAX_NOISE_MESSAGE];
        if let Ok(n) = state.write_message(&[], &mut buf) {
            buf.truncate(n);
            Ok(buf)
        } else {
            self.state = None;
            Err(CryptoError::HandshakeFailed)
        }
    }

    /// Reads the peer's next handshake message, which must carry no payload.
    ///
    /// # Errors
    /// [`CryptoError::BadState`] when it is our turn, the handshake is finished or dead;
    /// [`CryptoError::HandshakeFailed`] when the message does not authenticate (wrong code, wrong
    /// key, tampering), is malformed or carries a payload; [`CryptoError::WeakKey`] when the
    /// peer's static key is a low-order point. Every error kills the handshake.
    pub fn read_message(&mut self, message: &[u8]) -> Result<(), CryptoError> {
        let local_private = self.local_private;
        let state = self.live()?;
        if state.is_handshake_finished() || state.is_my_turn() {
            return Err(CryptoError::BadState);
        }
        let mut payload = vec![0u8; MAX_NOISE_MESSAGE];
        let result = match state.read_message(message, &mut payload) {
            Ok(0) => match state.get_remote_static() {
                Some(remote) => x25519(&local_private, remote).map(|_| ()),
                None => Ok(()),
            },
            Ok(_) | Err(_) => Err(CryptoError::HandshakeFailed),
        };
        if result.is_err() {
            self.state = None;
        }
        result
    }

    /// Whether the handshake is complete ([`Handshake::into_secure`] may be called).
    #[must_use]
    pub fn is_finished(&self) -> bool {
        self.state
            .as_ref()
            .is_some_and(HandshakeState::is_handshake_finished)
    }

    /// Whether we write the next message.
    #[must_use]
    pub fn is_my_turn(&self) -> bool {
        self.state
            .as_ref()
            .is_some_and(|s| !s.is_handshake_finished() && s.is_my_turn())
    }

    /// The peer's static public key, once known (from the start for `KK`, after the peer's
    /// second message for `XXpsk3`; authenticated only when the handshake is finished).
    #[must_use]
    pub fn remote_static(&self) -> Option<[u8; KEY_LEN]> {
        self.state.as_ref()?.get_remote_static()?.try_into().ok()
    }

    /// The handshake hash so far (final once finished): equal on both sides, unique per
    /// handshake.
    #[must_use]
    pub fn handshake_hash(&self) -> Option<[u8; HANDSHAKE_HASH_LEN]> {
        self.state.as_ref()?.get_handshake_hash().try_into().ok()
    }

    /// Turns a finished handshake into the frame channel.
    ///
    /// # Errors
    /// [`CryptoError::BadState`] unless the handshake is finished.
    pub fn into_secure(self) -> Result<SecureChannel, CryptoError> {
        let state = self.state.ok_or(CryptoError::BadState)?;
        if !state.is_handshake_finished() {
            return Err(CryptoError::BadState);
        }
        let remote = state
            .get_remote_static()
            .ok_or(CryptoError::BadState)
            .and_then(key32)?;
        let hash = state
            .get_handshake_hash()
            .try_into()
            .map_err(|_| CryptoError::BadState)?;
        let transport = state
            .into_stateless_transport_mode()
            .map_err(|_| CryptoError::BadState)?;
        Ok(SecureChannel::new(transport, remote, hash))
    }
}
