//! Ciphertext forwarder frames (WebSocket binary frames), used only when `welcome.forward` is true.
//!
//! ```text
//! offset 0   1 byte    type = 0x01
//! offset 1   16 bytes  room hash = SHA-256(UTF-8 room id)[0..16]
//! offset 17  4 bytes   peer id, big-endian: recipient (client -> relay) or sender (relay -> client)
//! offset 21  1..=65536 payload, opaque (already encrypted end to end by the peers)
//! ```

use std::fmt;

use sha2::{Digest, Sha256};

use crate::consts::{FORWARD_FRAME_TYPE, FORWARD_HEADER_LEN, FORWARD_PAYLOAD_MAX};
use crate::ids::{PeerId, RoomId};

/// First 16 bytes of SHA-256 over the room id; names the room in binary frames.
#[must_use]
pub fn room_hash(room: &RoomId) -> [u8; 16] {
    let digest = Sha256::digest(room.as_str().as_bytes());
    let mut out = [0u8; 16];
    out.copy_from_slice(&digest[..16]);
    out
}

/// A decoded forwarder frame borrowing its payload.
#[derive(Clone, Copy, PartialEq, Eq)]
pub struct ForwardFrame<'a> {
    /// See [`room_hash`].
    pub room_hash: [u8; 16],
    /// Recipient (client to relay) or sender (relay to client).
    pub peer: PeerId,
    /// Opaque payload.
    pub payload: &'a [u8],
}

impl fmt::Debug for ForwardFrame<'_> {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.debug_struct("ForwardFrame")
            .field("peer", &self.peer)
            .field("payload_len", &self.payload.len())
            .finish_non_exhaustive()
    }
}

/// Why a binary frame was rejected.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum ForwardError {
    /// Shorter than the header plus one payload byte.
    Truncated,
    /// Type byte is not 0x01.
    UnknownType,
    /// Payload over [`FORWARD_PAYLOAD_MAX`].
    TooLarge,
}

impl fmt::Display for ForwardError {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.write_str(match self {
            Self::Truncated => "forward frame is truncated",
            Self::UnknownType => "forward frame has an unknown type",
            Self::TooLarge => "forward payload is over the size limit",
        })
    }
}

impl std::error::Error for ForwardError {}

impl<'a> ForwardFrame<'a> {
    /// Parses a binary frame.
    ///
    /// # Errors
    /// See [`ForwardError`].
    pub fn decode(bytes: &'a [u8]) -> Result<Self, ForwardError> {
        let header = FORWARD_HEADER_LEN as usize;
        if bytes.len() <= header {
            return Err(ForwardError::Truncated);
        }
        if u32::from(bytes[0]) != FORWARD_FRAME_TYPE {
            return Err(ForwardError::UnknownType);
        }
        let payload = &bytes[header..];
        if payload.len() > FORWARD_PAYLOAD_MAX as usize {
            return Err(ForwardError::TooLarge);
        }
        let mut room_hash = [0u8; 16];
        room_hash.copy_from_slice(&bytes[1..17]);
        let peer = PeerId(u32::from_be_bytes([
            bytes[17], bytes[18], bytes[19], bytes[20],
        ]));
        Ok(Self {
            room_hash,
            peer,
            payload,
        })
    }

    /// Encodes the frame.
    ///
    /// # Errors
    /// [`ForwardError::Truncated`] for an empty payload, [`ForwardError::TooLarge`] over the limit.
    pub fn encode(&self) -> Result<Vec<u8>, ForwardError> {
        if self.payload.is_empty() {
            return Err(ForwardError::Truncated);
        }
        if self.payload.len() > FORWARD_PAYLOAD_MAX as usize {
            return Err(ForwardError::TooLarge);
        }
        let mut out = Vec::with_capacity(FORWARD_HEADER_LEN as usize + self.payload.len());
        out.push(FORWARD_FRAME_TYPE as u8);
        out.extend_from_slice(&self.room_hash);
        out.extend_from_slice(&self.peer.0.to_be_bytes());
        out.extend_from_slice(self.payload);
        Ok(out)
    }

    /// The same frame with the peer field replaced: the relay turns a recipient into the sender
    /// before delivery.
    #[must_use]
    pub fn with_peer(self, peer: PeerId) -> Self {
        Self { peer, ..self }
    }
}
