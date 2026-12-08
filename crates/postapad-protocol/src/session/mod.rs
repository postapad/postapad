//! Device-to-device sessions over the transport layers L1 (secure), L2 (resume) and L3
//! (channels). Contract: `docs/SESSION.md`; fixtures: `fixtures/session/`.
//!
//! - [`wire`]: the L2 frames and the L1 envelope.
//! - [`core`]: the L2/L3 state machine (outbox, acknowledgements, windows, link switching).
//! - [`secure`]: the L1 handshake on a lossy link and the encrypted frames after it.
//!
//! Everything here is sans-IO: callers feed events with the current time in ms and carry out the
//! returned actions; nothing reads a clock, sleeps or touches a socket.

pub mod core;
pub mod secure;
pub mod wire;

pub use self::core::{
    CloseReason, ConfigError, CoreAction, CoreConfig, SendError, SendResult, SendStatus,
    SessionCore, SessionState,
};
pub use self::secure::{
    NoiseChannel, NoiseError, NoiseHandshake, SecureAction, SecureConfig, SecureLink,
    SecureSendError, SecureState, is_initiator,
};
pub use self::wire::{
    AckEntry, Envelope, SessionFrame, WireError, decode_session_frame, encode_session_frame,
    envelope_frame, envelope_handshake, open_envelope,
};
