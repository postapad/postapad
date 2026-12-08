//! Session wire format: the L1 envelope on a link and the L2 frames inside encrypted L1 frames.
//!
//! Contract: `docs/SESSION.md` sections 2.1 and 3. Fixtures: `fixtures/session/wire.json`, run by
//! this crate and by the TypeScript package (`packages/protocol/src/session/wire.ts`).

use std::fmt;

use crate::consts::SIGNAL_BODY_MAX;

/// Version of the L2 frames, carried in `hello`.
pub const SESSION_WIRE_V: u8 = 1;

/// Every link carries frames up to this many bytes (the relay's signal body limit).
pub const LINK_FRAME_MAX: usize = SIGNAL_BODY_MAX as usize;
/// Bytes an encrypted frame adds to its plaintext (8-byte counter + 16-byte tag; `docs/CRYPTO.md`).
pub const CRYPTO_FRAME_OVERHEAD: usize = 24;
/// L1 envelope type byte of a handshake message.
pub const ENVELOPE_HANDSHAKE: u8 = 0x01;
/// L1 envelope type byte of an encrypted frame.
pub const ENVELOPE_FRAME: u8 = 0x02;
/// Largest L2 frame: one envelope byte and the crypto overhead must still fit a link frame.
pub const SESSION_FRAME_MAX: usize = LINK_FRAME_MAX - 1 - CRYPTO_FRAME_OVERHEAD;
/// Longest channel name.
pub const CHANNEL_NAME_MAX: usize = 32;
/// Longest message id.
pub const MESSAGE_ID_MAX: usize = 64;
/// Largest `data` header: type, channel (length + 32), seq, id (length + 64).
pub const DATA_HEADER_MAX: usize = 1 + 1 + CHANNEL_NAME_MAX + 4 + 1 + MESSAGE_ID_MAX;
/// Largest channel message.
pub const MESSAGE_MAX: usize = SESSION_FRAME_MAX - DATA_HEADER_MAX;
/// Session ids are 16 random bytes per side.
pub const SESSION_ID_LEN: usize = 16;
/// Sequence numbers above `next` that one acknowledgement can mark as received (64-bit map).
pub const ACK_MAP_BITS: u32 = 64;
/// Highest sequence number a sender uses (so `next` always fits 32 bits).
pub const SEQ_MAX: u32 = 0xffff_fffe;

/// Close code: the session ended normally.
pub const CLOSE_NORMAL: u8 = 0;
/// Close code: the peer speaks another version.
pub const CLOSE_BAD_VERSION: u8 = 1;
/// Close code: the peer restarted (a new session id).
pub const CLOSE_RESTARTED: u8 = 2;

const T_HELLO: u8 = 0x01;
const T_DATA: u8 = 0x02;
const T_ACK: u8 = 0x03;
const T_CLOSE: u8 = 0x04;
const T_PING: u8 = 0x05;
const T_PONG: u8 = 0x06;

/// Most entries one acknowledgement list can carry (the count is one byte).
const ACK_ENTRIES_MAX: usize = 255;

/// Whether `name` is a channel name: 1-32 characters matching `[a-z][a-z0-9-]*`.
#[must_use]
pub fn is_channel_name(name: &str) -> bool {
    channel_bytes_ok(name.as_bytes())
}

/// Whether `id` is an app-given message id: 1-64 characters of `[A-Za-z0-9._:-]`.
#[must_use]
pub fn is_message_id(id: &str) -> bool {
    id_bytes_ok(id.as_bytes())
}

fn channel_bytes_ok(b: &[u8]) -> bool {
    match b.split_first() {
        Some((first, rest)) if b.len() <= CHANNEL_NAME_MAX => {
            first.is_ascii_lowercase()
                && rest
                    .iter()
                    .all(|c| c.is_ascii_lowercase() || c.is_ascii_digit() || *c == b'-')
        }
        _ => false,
    }
}

fn id_bytes_ok(b: &[u8]) -> bool {
    !b.is_empty()
        && b.len() <= MESSAGE_ID_MAX
        && b.iter()
            .all(|c| c.is_ascii_alphanumeric() || matches!(c, b'.' | b'_' | b':' | b'-'))
}

/// Receive state of one channel: every seq below `next` was delivered; `have` lists buffered seqs
/// above it.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct AckEntry {
    /// Channel name.
    pub channel: String,
    /// Every seq below this was delivered.
    pub next: u32,
    /// Ascending, each in `next + 1 ..= next + 64`.
    pub have: Vec<u32>,
}

/// One L2 frame (the plaintext of one encrypted L1 frame).
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum SessionFrame {
    /// Starts (and resumes) the session on a link.
    Hello {
        /// Wire version ([`SESSION_WIRE_V`]).
        v: u8,
        /// The sender has read the receiver's `hello` on this link.
        seen: bool,
        /// The sender's session id; [`SESSION_ID_LEN`] bytes on the wire.
        sid: Vec<u8>,
        /// Receive state of every channel that has received data.
        acks: Vec<AckEntry>,
    },
    /// One channel message.
    Data {
        /// Channel name.
        channel: String,
        /// Sequence number within the channel.
        seq: u32,
        /// App-given id, or `""` for the automatic id `#<seq>`.
        id: String,
        /// The message.
        payload: Vec<u8>,
    },
    /// Receive state of some channels.
    Ack {
        /// At least one entry.
        acks: Vec<AckEntry>,
    },
    /// Ends the session ([`CLOSE_NORMAL`], [`CLOSE_BAD_VERSION`], [`CLOSE_RESTARTED`]).
    Close {
        /// Close code.
        code: u8,
    },
    /// Liveness probe.
    Ping,
    /// Answer to [`SessionFrame::Ping`].
    Pong,
}

/// Why a frame cannot be decoded or encoded. Never carries frame content.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash)]
pub enum WireError {
    /// Too short for the next field, bytes left over, a reserved flag bit set.
    BadFrame,
    /// Type byte not in the table.
    UnknownType,
    /// Channel name length 0 or over 32, or a character outside the rule.
    BadChannel,
    /// Id length over 64 or a character outside the rule.
    BadId,
    /// No entries in `ack`, a repeated channel, a map bit past 2³² - 1 (or, when encoding, a
    /// `have` list that the map cannot carry).
    BadAck,
    /// Frame over [`SESSION_FRAME_MAX`] bytes.
    TooLarge,
}

impl WireError {
    /// The stable, language-neutral code used by the fixtures and the TypeScript implementation.
    #[must_use]
    pub fn code(self) -> &'static str {
        match self {
            WireError::BadFrame => "bad-frame",
            WireError::UnknownType => "unknown-type",
            WireError::BadChannel => "bad-channel",
            WireError::BadId => "bad-id",
            WireError::BadAck => "bad-ack",
            WireError::TooLarge => "too-large",
        }
    }
}

impl fmt::Display for WireError {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.write_str(self.code())
    }
}

impl std::error::Error for WireError {}

struct Reader<'a> {
    bytes: &'a [u8],
    pos: usize,
}

impl<'a> Reader<'a> {
    fn done(&self) -> bool {
        self.pos == self.bytes.len()
    }

    fn u8(&mut self) -> Result<u8, WireError> {
        let b = *self.bytes.get(self.pos).ok_or(WireError::BadFrame)?;
        self.pos += 1;
        Ok(b)
    }

    fn u32(&mut self) -> Result<u32, WireError> {
        let b = self.take(4)?;
        Ok(u32::from_be_bytes([b[0], b[1], b[2], b[3]]))
    }

    fn take(&mut self, n: usize) -> Result<&'a [u8], WireError> {
        let end = self.pos.checked_add(n).ok_or(WireError::BadFrame)?;
        let out = self.bytes.get(self.pos..end).ok_or(WireError::BadFrame)?;
        self.pos = end;
        Ok(out)
    }

    fn rest(&mut self) -> &'a [u8] {
        let out = &self.bytes[self.pos..];
        self.pos = self.bytes.len();
        out
    }

    fn channel(&mut self) -> Result<String, WireError> {
        let len = usize::from(self.u8()?);
        if len == 0 || len > CHANNEL_NAME_MAX {
            return Err(WireError::BadChannel);
        }
        let b = self.take(len)?;
        if !channel_bytes_ok(b) {
            return Err(WireError::BadChannel);
        }
        Ok(ascii(b))
    }

    fn acks(&mut self, min: usize) -> Result<Vec<AckEntry>, WireError> {
        let count = usize::from(self.u8()?);
        if count < min {
            return Err(WireError::BadAck);
        }
        let mut out: Vec<AckEntry> = Vec::with_capacity(count);
        for _ in 0..count {
            let channel = self.channel()?;
            let next = self.u32()?;
            let hi = self.u32()?;
            let lo = self.u32()?;
            if out.iter().any(|e| e.channel == channel) {
                return Err(WireError::BadAck);
            }
            let map = (u64::from(hi) << 32) | u64::from(lo);
            let mut have = Vec::new();
            for bit in 0..ACK_MAP_BITS {
                if (map >> bit) & 1 == 0 {
                    continue;
                }
                let seq = u64::from(next) + 1 + u64::from(bit);
                have.push(u32::try_from(seq).map_err(|_| WireError::BadAck)?);
            }
            out.push(AckEntry {
                channel,
                next,
                have,
            });
        }
        Ok(out)
    }
}

/// Bytes already checked to be ASCII as a string.
fn ascii(b: &[u8]) -> String {
    b.iter().map(|&c| char::from(c)).collect()
}

/// Decodes one L2 frame (the plaintext of one L1 frame).
///
/// # Errors
/// The first rule of `docs/SESSION.md` section 3 that the bytes break.
pub fn decode_session_frame(bytes: &[u8]) -> Result<SessionFrame, WireError> {
    if bytes.len() > SESSION_FRAME_MAX {
        return Err(WireError::TooLarge);
    }
    let mut r = Reader { bytes, pos: 0 };
    let frame = match r.u8()? {
        T_HELLO => {
            let v = r.u8()?;
            let flags = r.u8()?;
            if flags & !1 != 0 {
                return Err(WireError::BadFrame);
            }
            let sid = r.take(SESSION_ID_LEN)?.to_vec();
            SessionFrame::Hello {
                v,
                seen: flags & 1 == 1,
                sid,
                acks: r.acks(0)?,
            }
        }
        T_DATA => {
            let channel = r.channel()?;
            let seq = r.u32()?;
            let id_len = usize::from(r.u8()?);
            if id_len > MESSAGE_ID_MAX {
                return Err(WireError::BadId);
            }
            let id = if id_len == 0 {
                String::new()
            } else {
                let b = r.take(id_len)?;
                if !id_bytes_ok(b) {
                    return Err(WireError::BadId);
                }
                ascii(b)
            };
            return Ok(SessionFrame::Data {
                channel,
                seq,
                id,
                payload: r.rest().to_vec(),
            });
        }
        T_ACK => SessionFrame::Ack { acks: r.acks(1)? },
        T_CLOSE => SessionFrame::Close { code: r.u8()? },
        T_PING => SessionFrame::Ping,
        T_PONG => SessionFrame::Pong,
        _ => return Err(WireError::UnknownType),
    };
    if !r.done() {
        return Err(WireError::BadFrame);
    }
    Ok(frame)
}

fn put_channel(out: &mut Vec<u8>, name: &str) -> Result<(), WireError> {
    if !is_channel_name(name) {
        return Err(WireError::BadChannel);
    }
    out.push(name.len() as u8);
    out.extend_from_slice(name.as_bytes());
    Ok(())
}

fn put_acks(out: &mut Vec<u8>, entries: &[AckEntry], min: usize) -> Result<(), WireError> {
    if entries.len() < min || entries.len() > ACK_ENTRIES_MAX {
        return Err(WireError::BadAck);
    }
    out.push(entries.len() as u8);
    for (i, e) in entries.iter().enumerate() {
        if entries[..i].iter().any(|p| p.channel == e.channel) {
            return Err(WireError::BadAck);
        }
        let mut map: u64 = 0;
        let mut last = u64::from(e.next);
        for &seq in &e.have {
            let seq = u64::from(seq);
            if seq <= last {
                return Err(WireError::BadAck);
            }
            let bit = seq - u64::from(e.next) - 1;
            if bit >= u64::from(ACK_MAP_BITS) {
                return Err(WireError::BadAck);
            }
            last = seq;
            map |= 1 << bit;
        }
        put_channel(out, &e.channel)?;
        out.extend_from_slice(&e.next.to_be_bytes());
        out.extend_from_slice(&map.to_be_bytes());
    }
    Ok(())
}

fn finish(out: Vec<u8>) -> Result<Vec<u8>, WireError> {
    if out.len() > SESSION_FRAME_MAX {
        return Err(WireError::TooLarge);
    }
    Ok(out)
}

/// Encodes a `data` frame from borrowed parts (the state machine sends without copying a frame).
///
/// # Errors
/// As [`encode_session_frame`].
pub fn encode_data(
    channel: &str,
    seq: u32,
    id: &str,
    payload: &[u8],
) -> Result<Vec<u8>, WireError> {
    if !id.is_empty() && !is_message_id(id) {
        return Err(WireError::BadId);
    }
    if !is_channel_name(channel) {
        return Err(WireError::BadChannel);
    }
    let len = 1 + 1 + channel.len() + 4 + 1 + id.len() + payload.len();
    if len > SESSION_FRAME_MAX {
        return Err(WireError::TooLarge);
    }
    let mut out = Vec::with_capacity(len);
    out.push(T_DATA);
    put_channel(&mut out, channel)?;
    out.extend_from_slice(&seq.to_be_bytes());
    out.push(id.len() as u8);
    out.extend_from_slice(id.as_bytes());
    out.extend_from_slice(payload);
    Ok(out)
}

/// Encodes one L2 frame canonically.
///
/// # Errors
/// [`WireError`] for a value the format cannot carry, checked in the order of the TypeScript
/// implementation: header fields, then ids, then acknowledgement entries (each entry's `have`
/// list before its channel name), then the total size.
pub fn encode_session_frame(frame: &SessionFrame) -> Result<Vec<u8>, WireError> {
    match frame {
        SessionFrame::Hello { v, seen, sid, acks } => {
            if sid.len() != SESSION_ID_LEN {
                return Err(WireError::BadFrame);
            }
            let mut out = vec![T_HELLO, *v, u8::from(*seen)];
            out.extend_from_slice(sid);
            put_acks(&mut out, acks, 0)?;
            finish(out)
        }
        SessionFrame::Data {
            channel,
            seq,
            id,
            payload,
        } => encode_data(channel, *seq, id, payload),
        SessionFrame::Ack { acks } => {
            let mut out = vec![T_ACK];
            put_acks(&mut out, acks, 1)?;
            finish(out)
        }
        SessionFrame::Close { code } => Ok(vec![T_CLOSE, *code]),
        SessionFrame::Ping => Ok(vec![T_PING]),
        SessionFrame::Pong => Ok(vec![T_PONG]),
    }
}

/// L1 envelope of handshake message number `step` (0-based, counting both directions).
#[must_use]
pub fn envelope_handshake(step: u8, message: &[u8]) -> Vec<u8> {
    let mut out = Vec::with_capacity(2 + message.len());
    out.push(ENVELOPE_HANDSHAKE);
    out.push(step);
    out.extend_from_slice(message);
    out
}

/// L1 envelope of an encrypted frame.
#[must_use]
pub fn envelope_frame(frame: &[u8]) -> Vec<u8> {
    let mut out = Vec::with_capacity(1 + frame.len());
    out.push(ENVELOPE_FRAME);
    out.extend_from_slice(frame);
    out
}

/// One link frame, split.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Envelope<'a> {
    /// Handshake message number `step` (0-based, both directions).
    Handshake {
        /// Position in the handshake.
        step: u8,
        /// The Noise message (possibly empty).
        message: &'a [u8],
    },
    /// One encrypted frame.
    Frame(&'a [u8]),
}

/// Splits an L1 envelope; `None` for anything else (ignored by receivers).
#[must_use]
pub fn open_envelope(bytes: &[u8]) -> Option<Envelope<'_>> {
    if bytes.len() > LINK_FRAME_MAX || bytes.len() < 2 {
        return None;
    }
    match bytes[0] {
        ENVELOPE_HANDSHAKE => Some(Envelope::Handshake {
            step: bytes[1],
            message: &bytes[2..],
        }),
        ENVELOPE_FRAME => Some(Envelope::Frame(&bytes[1..])),
        _ => None,
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn names_and_ids() {
        assert!(is_channel_name("transfer"));
        assert!(is_channel_name("a-1"));
        assert!(is_channel_name(&"a".repeat(32)));
        assert!(!is_channel_name(&"a".repeat(33)));
        assert!(!is_channel_name(""));
        assert!(!is_channel_name("1a"));
        assert!(!is_channel_name("Ab"));
        assert!(!is_channel_name("한"));
        assert!(is_message_id("c:1.x_y-Z"));
        assert!(!is_message_id(""));
        assert!(!is_message_id("#1"));
        assert!(!is_message_id("a b"));
        assert!(!is_message_id(&"a".repeat(65)));
    }

    #[test]
    fn constants_match_the_document() {
        assert_eq!(SESSION_FRAME_MAX, 16_359);
        assert_eq!(DATA_HEADER_MAX, 103);
        assert_eq!(MESSAGE_MAX, 16_256);
    }
}
