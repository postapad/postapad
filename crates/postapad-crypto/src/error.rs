use std::fmt;

/// Why a crypto operation failed. [`CryptoError::code`] is the stable, language-neutral name that
/// the vectors in `fixtures/crypto/` and the WebAssembly build use (the JavaScript error message
/// is exactly this code). Errors never contain key material or frame content.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash)]
pub enum CryptoError {
    /// A key, seed or secret has the wrong length, or a code, nameplate or day is malformed.
    BadInput,
    /// A public key is a low-order point: the X25519 result is all zero.
    WeakKey,
    /// The PAKE message from the peer is malformed or a reflection of our own.
    PakeFailed,
    /// Out-of-order use: writing when it is the peer's turn, using a finished or failed object.
    BadState,
    /// A handshake message failed to authenticate (wrong code, wrong key, tampering) or carried a
    /// payload.
    HandshakeFailed,
    /// A frame is shorter than its header and tag, or carries the reserved counter.
    BadFrame,
    /// A plaintext or frame is over the size limit.
    TooLarge,
    /// A frame with this counter was already opened.
    Replay,
    /// A frame's counter is older than the replay window.
    Stale,
    /// A frame failed to authenticate (wrong key, wrong direction, tampering).
    Decrypt,
    /// The send counter is used up; a new handshake is needed.
    Exhausted,
    /// The operating system's random number generator failed.
    Random,
}

impl CryptoError {
    /// Every error, in a fixed order.
    pub const ALL: [CryptoError; 12] = [
        CryptoError::BadInput,
        CryptoError::WeakKey,
        CryptoError::PakeFailed,
        CryptoError::BadState,
        CryptoError::HandshakeFailed,
        CryptoError::BadFrame,
        CryptoError::TooLarge,
        CryptoError::Replay,
        CryptoError::Stale,
        CryptoError::Decrypt,
        CryptoError::Exhausted,
        CryptoError::Random,
    ];

    /// The stable code, kebab-case.
    #[must_use]
    pub fn code(self) -> &'static str {
        match self {
            CryptoError::BadInput => "bad-input",
            CryptoError::WeakKey => "weak-key",
            CryptoError::PakeFailed => "pake-failed",
            CryptoError::BadState => "bad-state",
            CryptoError::HandshakeFailed => "handshake-failed",
            CryptoError::BadFrame => "bad-frame",
            CryptoError::TooLarge => "too-large",
            CryptoError::Replay => "replay",
            CryptoError::Stale => "stale",
            CryptoError::Decrypt => "decrypt",
            CryptoError::Exhausted => "exhausted",
            CryptoError::Random => "random",
        }
    }
}

impl fmt::Display for CryptoError {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.write_str(self.code())
    }
}

impl std::error::Error for CryptoError {}
