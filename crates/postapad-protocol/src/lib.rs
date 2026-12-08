//! Wire types of the Postapad relay protocol (see `docs/PROTOCOL.md`).
//!
//! - [`message`]: control messages (JSON text frames tagged by `t`), the source of the generated
//!   TypeScript types in `packages/protocol/src/gen/`.
//! - [`ids`]: validated scalars (message ids, rooms, tokens, opaque bodies).
//! - [`codec`]: frame parsing with size limits and errors that never quote the frame.
//! - [`forward`]: binary forwarder frames.
//! - [`consts`]: versions, limits and client timing rules.
//! - [`session`]: device sessions (`docs/SESSION.md`): session frames, the secure-link envelope
//!   and handshake, and the resume/channel state machine.
//!
//! The crate does no I/O; the session state machines are sans-IO (events in, actions out).
#![forbid(unsafe_code)]

pub mod codec;
pub mod consts;
pub mod forward;
pub mod ids;
pub mod message;
pub mod session;
pub mod typescript;

pub use codec::{DecodeError, parse_client, parse_relay};
pub use consts::{MIN_PROTOCOL_V, PROTOCOL_V};
pub use forward::{ForwardError, ForwardFrame, room_hash};
pub use ids::{
    AuthToken, Body, ClientName, InvalidValue, MsgId, Nameplate, PeerId, ResumeToken, RoomId,
    SessionId,
};
pub use message::{ClientMessage, ErrorCode, PeerState, RelayMessage};

/// The protocol version a connection uses: the lower of both sides' versions, or `None` when that
/// is below the other side's minimum (`bad-version`).
#[must_use]
pub fn negotiate(client_v: u32, relay_v: u32, min_client_v: u32) -> Option<u32> {
    let v = client_v.min(relay_v);
    (v >= min_client_v && client_v >= min_client_v).then_some(v)
}

#[cfg(test)]
mod tests {
    use super::negotiate;

    #[test]
    fn version_negotiation() {
        assert_eq!(negotiate(1, 1, 1), Some(1));
        assert_eq!(negotiate(3, 2, 1), Some(2));
        assert_eq!(negotiate(1, 2, 2), None);
        assert_eq!(negotiate(2, 3, 1), Some(2));
    }
}
